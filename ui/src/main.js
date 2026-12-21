// Pi Swarm Side Panel - app entrypoint.
//
// Contract: ui/CONTRACT.md sections 2 and 4.6.
// Connects the MCP Apps bridge, the store and every mounted view. Owns the
// shared `actions` object, snapshot sync, visibility-aware polling, the
// tab / split-view sync and the single-key shortcuts.
//
// Rules applied:
// - Polling is a setTimeout chain: 2.5s when healthy, exponential backoff to
//   15s on errors, paused while hidden, immediate catch-up when visible.
// - At >= 760px both panels are visible, so both are updated.
// - Shortcuts never fire in text fields, during IME, with modifiers, or
//   while a dialog is open.
// - DOM is built by the views; this file never writes markup.

import { createMcpBridge } from './bridge/mcp-client.js';
import { createStore, TABS } from './state/store.js';
import { announce, closeAccessibleDialog } from './utils/a11y.js';
import { parseModelsRaw } from './utils/format.js';
import { mountHeaderNav } from './components/header-nav.js';
import { mountBoardFeed } from './views/board-feed.js';
import { mountBoardComposer } from './components/board-composer.js';
import { mountWorkersView } from './views/workers-view.js';
import { mountWorkerDrawer } from './components/worker-drawer.js';
import { mountSpawnDialog } from './components/spawn-dialog.js';
import { mountConfirmDialog, createToastManager } from './components/confirm-toast.js';

const POLL_ACTIVE_MS = 2500;
const POLL_MAX_MS = 15000;
const SNAPSHOT_LIMIT = 200;
const SPLIT_MIN_WIDTH = 760;
const ANNOUNCE_DEBOUNCE_MS = 1500;
const COORDINATOR = 'coordinator';
const LEGACY_TABS = Object.freeze({ overview: 'workers', board: 'live', graph: 'workers', diffs: 'workers' });
const LOG = '[pi-swarm]';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTab(tab) {
  if (TABS.includes(tab)) return tab;
  return typeof tab === 'string' ? LEGACY_TABS[tab] || null : null;
}

function errorText(err) {
  if (!err) return 'Unknown error.';
  if (typeof err === 'string') return err;
  return typeof err.message === 'string' && err.message ? err.message : String(err);
}

/** Drop undefined, null, empty strings and empty arrays from tool arguments. */
function compact(args) {
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && !value.trim()) continue;
    if (Array.isArray(value) && !value.length) continue;
    out[key] = typeof value === 'string' ? value.trim() : value;
  }
  return out;
}

function isEditable(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type);
}

function deepActiveElement(doc) {
  let el = doc.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

export function bootPanel(root = document) {
  const doc = root.ownerDocument || root;
  const byId = (id) => (typeof root.getElementById === 'function' ? root.getElementById(id) : root.querySelector(`#${id}`));
  const els = {
    app: byId('app'),
    header: byId('panel-header'),
    viewWorkers: byId('view-workers'),
    viewLive: byId('view-live'),
    feed: byId('board-feed-root'),
    composer: byId('board-composer-root'),
    drawer: byId('worker-drawer-dialog'),
    spawn: byId('spawn-dialog'),
    confirm: byId('confirm-dialog'),
    toasts: byId('toast-region'),
  };
  if (!els.app) throw new Error('The panel shell (#app) is missing.');

  const store = createStore();
  const ctrl = new AbortController();
  const ui = {};
  const rt = {
    destroyed: false,
    split: false,
    hydrated: false,
    gen: 0,
    failures: 0,
    pollTimer: 0,
    syncing: null,
    frame: null,
    pendingWorker: null,
    requestedSwarmId: null,
    pinnedSwarmId: null,
    sessionId: null,
    newCount: 0,
    announceTimer: 0,
  };
  const on = (target, type, fn, opts = {}) => target?.addEventListener(type, fn, { ...opts, signal: ctrl.signal });
  const guard = (label, fn) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.error(`${LOG} ${label} failed.`, err);
      return undefined;
    }
  };

  // -------------------------------------------------------------------------
  // Bridge
  // -------------------------------------------------------------------------

  const bridge = createMcpBridge({
    onToolInput: guard('Tool input', (args) => {
      const tab = normalizeTab(args.tab) || (args.worker ? 'workers' : null);
      if (tab) actions.setTab(tab);
      if (typeof args.swarm_id === 'string' && args.swarm_id) {
        rt.pinnedSwarmId = args.swarm_id;
        rt.requestedSwarmId = args.swarm_id;
      }
      if (typeof args.session_id === 'string' && args.session_id) {
        rt.sessionId = args.session_id;
      }
      if (typeof args.worker === 'string' && args.worker) rt.pendingWorker = args.worker;
    }),
    onToolResult: guard('Tool result', (data) => {
      if (!isPlainObject(data)) return;
      const snap = data.snapshot;
      const state = store.getState();
      if (isPlainObject(snap)) {
        const incomingId = snap.has_swarm && typeof snap.active_swarm_id === 'string' ? snap.active_swarm_id : null;
        const explicitSwitch = Boolean(
          rt.requestedSwarmId || (rt.sessionId && incomingId && incomingId !== state.activeSwarmId),
        );
        const sameSwarmNewer = snap.active_swarm_id === state.activeSwarmId && Number(snap.head_seq) >= state.headSeq;
        if (!rt.hydrated || explicitSwitch || sameSwarmNewer) {
          store.applySnapshot({ ...snap, delta: false });
          rt.hydrated = true;
          rt.pinnedSwarmId = incomingId;
          rt.requestedSwarmId = null;
        }
      }
      const tab = normalizeTab(data.initial_tab);
      if (tab) actions.setTab(tab);
      if (typeof data.focus_worker === 'string' && data.focus_worker) rt.pendingWorker = data.focus_worker;
      flushPendingWorker();
    }),
    onHostContext: guard('Host context', (ctx) => {
      if (ctx && (ctx.theme === 'dark' || ctx.theme === 'light')) store.setState({ theme: ctx.theme });
    }),
  });

  async function ensureBridge() {
    if (bridge.isConnected()) return;
    const info = await bridge.connect();
    if (!info?.connected) throw info?.error || new Error('Cannot connect to the host.');
    const capabilities = { ...store.getState().capabilities, ...bridge.getCapabilities() };
    store.setState({ connected: true, capabilities });
    if (!capabilities.serverTools) throw new Error('The host cannot call server tools here.');
  }

  async function call(name, args = {}) {
    await ensureBridge();
    return bridge.callTool(name, compact(args));
  }

  const swarmArg = () => rt.pinnedSwarmId || store.getState().activeSwarmId || rt.requestedSwarmId || undefined;

  // -------------------------------------------------------------------------
  // Sync and polling
  // -------------------------------------------------------------------------

  async function runSync({ full = false, swarmId } = {}) {
    const gen = rt.gen;
    const state = store.getState();
    const target = swarmId || rt.requestedSwarmId || rt.pinnedSwarmId || state.activeSwarmId || undefined;
    const sinceSeq = full || !rt.hydrated || (target && target !== state.activeSwarmId) ? 0 : state.headSeq;
    try {
      const data = await call('swarm_ui_snapshot', {
        swarm_id: target,
        session_id: target ? undefined : rt.sessionId || undefined,
        since_seq: sinceSeq,
        limit: SNAPSHOT_LIMIT,
      });
      if (gen !== rt.gen || rt.destroyed) return null;
      if (!isPlainObject(data)) throw new Error('The snapshot has an unexpected shape.');
      if (sinceSeq > 0 && data.has_swarm && data.active_swarm_id !== store.getState().activeSwarmId) {
        return runSync({ full: true, swarmId: data.active_swarm_id || undefined });
      }
      store.applySnapshot(data);
      rt.hydrated = true;
      rt.requestedSwarmId = null;
      rt.pinnedSwarmId = data.has_swarm && typeof data.active_swarm_id === 'string' ? data.active_swarm_id : null;
      rt.failures = 0;
      const { pollEnabled } = store.getState();
      store.setState({ connected: true, pollStatus: pollEnabled ? 'live' : 'paused', lastSyncedAt: new Date().toISOString() });
      flushPendingWorker();
      return data;
    } catch (err) {
      if (gen === rt.gen && !rt.destroyed) {
        rt.failures += 1;
        store.setState({ loading: false, pollStatus: 'error', ...(rt.hydrated ? {} : { error: errorText(err) }) });
      }
      throw new Error(`Cannot load the swarm: ${errorText(err)}`, { cause: err });
    }
  }

  function sync(opts = {}) {
    if (rt.syncing && !opts.full && !opts.swarmId) return rt.syncing;
    const task = (rt.syncing ? rt.syncing.catch(() => null) : Promise.resolve()).then(() => runSync(opts));
    rt.syncing = task;
    const clear = () => {
      if (rt.syncing === task) rt.syncing = null;
    };
    task.then(clear, clear);
    return task;
  }

  function pollDelay() {
    return rt.failures ? Math.min(POLL_MAX_MS, POLL_ACTIVE_MS * 2 ** rt.failures) : POLL_ACTIVE_MS;
  }

  function schedulePoll(delay = pollDelay()) {
    clearTimeout(rt.pollTimer);
    rt.pollTimer = 0;
    if (rt.destroyed || doc.hidden || !store.getState().pollEnabled) return;
    rt.pollTimer = setTimeout(async () => {
      rt.pollTimer = 0;
      try {
        await sync();
      } catch (err) {
        console.warn(`${LOG} Poll failed.`, err);
      }
      schedulePoll();
    }, delay);
  }

  function flushPendingWorker() {
    if (!rt.pendingWorker || !rt.hydrated) return;
    const name = rt.pendingWorker;
    rt.pendingWorker = null;
    actions.openWorkerDrawer(name);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function update(view, state) {
    if (!view || typeof view.update !== 'function') return;
    try {
      view.update(state);
    } catch (err) {
      console.error(`${LOG} View update failed.`, err);
    }
  }

  function render() {
    if (rt.destroyed) return;
    let state = store.getState();
    const liveVisible = rt.split || state.activeTab === 'live';
    const workersVisible = rt.split || state.activeTab === 'workers';
    if (liveVisible && !doc.hidden && state.lastSeenBoardSeq !== state.headSeq) {
      store.markBoardSeen();
      state = store.getState();
    }
    const theme = state.theme === 'dark' ? 'dark' : 'light';
    if (doc.documentElement && doc.documentElement.dataset.theme !== theme) doc.documentElement.dataset.theme = theme;
    els.app.dataset.activeTab = state.activeTab;
    els.app.dataset.layout = rt.split ? 'split' : 'tabs';
    if (els.viewWorkers) els.viewWorkers.hidden = !workersVisible;
    if (els.viewLive) els.viewLive.hidden = !liveVisible;
    update(ui.header, state);
    if (workersVisible) update(ui.workers, state);
    if (liveVisible) {
      update(ui.feed, state);
      update(ui.composer, state);
    }
    update(ui.drawer, state);
    update(ui.spawn, state);
  }

  function cancelFrame() {
    if (!rt.frame) return;
    if (rt.frame.raf) cancelAnimationFrame(rt.frame.raf);
    else clearTimeout(rt.frame.timer);
    rt.frame = null;
  }

  function scheduleRender() {
    if (rt.frame || rt.destroyed) return;
    const run = () => {
      rt.frame = null;
      render();
    };
    rt.frame = !doc.hidden && typeof requestAnimationFrame === 'function' ? { raf: requestAnimationFrame(run) } : { timer: setTimeout(run, 16) };
  }

  function renderNow() {
    cancelFrame();
    render();
  }

  function measure() {
    const split = els.app.getBoundingClientRect().width >= SPLIT_MIN_WIDTH;
    if (split !== rt.split) {
      rt.split = split;
      scheduleRender();
    }
  }

  // Announce new worker posts (debounced). Reset on swarm switch.
  function trackMessages(next, prev) {
    if (!rt.hydrated || next.activeSwarmId !== prev.activeSwarmId || next.headSeq <= prev.headSeq) return;
    const fresh = next.messages.filter((m) => m.seq > prev.headSeq && m.agent !== COORDINATOR).length;
    if (!fresh) return;
    rt.newCount += fresh;
    clearTimeout(rt.announceTimer);
    rt.announceTimer = setTimeout(() => {
      const n = rt.newCount;
      rt.newCount = 0;
      if (n) announce(n === 1 ? '1 new message.' : `${n} new messages.`);
    }, ANNOUNCE_DEBOUNCE_MS);
  }

  // -------------------------------------------------------------------------
  // Actions (CONTRACT.md section 4.6)
  // -------------------------------------------------------------------------

  function notify(opts) {
    const toast = typeof opts === 'string' ? { message: opts } : opts || {};
    if (!toast.message) return;
    if (ui.toasts && typeof ui.toasts.show === 'function') {
      try {
        ui.toasts.show(toast);
        return;
      } catch (err) {
        console.error(`${LOG} Toast failed.`, err);
      }
    }
    announce(toast.message, toast.kind === 'error' ? 'assertive' : 'polite');
  }

  async function mutate(label, fn, success) {
    try {
      const data = await fn();
      const message = typeof success === 'function' ? success(data) : success;
      if (message) notify({ message, kind: 'success' });
      sync({ full: false }).catch(() => {});
      return data;
    } catch (err) {
      notify({ message: `${label}: ${errorText(err)}`, kind: 'error', assertive: true });
      throw err;
    }
  }

  function closeDrawer() {
    if (els.drawer && els.drawer.open) closeAccessibleDialog(els.drawer);
  }

  function afterDrawerClosed(fn) {
    if (els.drawer && els.drawer.open) {
      els.drawer.addEventListener('close', () => setTimeout(fn, 0), { once: true });
      closeDrawer();
    } else {
      fn();
    }
  }

  async function writeClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall back to a hidden textarea below.
    }
    const area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'sr-only';
    doc.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = doc.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }

  const actions = {
    async refresh({ full = false, quiet = false } = {}) {
      try {
        const data = await sync({ full });
        if (!quiet) announce('Swarm updated.');
        return data;
      } catch (err) {
        if (!quiet) notify({ message: errorText(err), kind: 'error' });
        return null;
      } finally {
        schedulePoll();
      }
    },
    togglePoll() {
      const pollEnabled = !store.getState().pollEnabled;
      store.setState({ pollEnabled, pollStatus: pollEnabled ? 'live' : 'paused' });
      announce(pollEnabled ? 'Live updates on.' : 'Live updates paused.');
      if (pollEnabled) schedulePoll(0);
      else schedulePoll();
    },
    async switchSwarm(swarmId) {
      if (typeof swarmId !== 'string' || !swarmId || swarmId === store.getState().activeSwarmId) return;
      rt.gen += 1;
      rt.pinnedSwarmId = swarmId;
      rt.requestedSwarmId = swarmId;
      closeDrawer();
      store.setState({ loading: true });
      await actions.refresh({ full: true, quiet: true });
      const swarm = store.getState().swarm;
      if (swarm) announce(`Switched to ${swarm.title || swarm.swarm_id}.`);
    },
    setTab(tab) {
      const next = normalizeTab(tab);
      if (next) store.setActiveTab(next);
    },
    openSpawnDialog(mode = 'worker') {
      ui.spawn?.open?.(mode === 'swarm' ? 'swarm' : 'worker');
    },
    openWorkerDrawer(memberName) {
      if (typeof memberName !== 'string' || !memberName) return;
      store.setState({ selectedWorker: memberName });
      ui.drawer?.open?.(memberName);
    },
    mentionWorker(memberName) {
      if (typeof memberName !== 'string' || !memberName) return;
      afterDrawerClosed(() => {
        if (!rt.split) store.setActiveTab('live');
        renderNow();
        ui.composer?.insertMention?.(memberName);
      });
    },
    filterByMember(name) {
      const member = typeof name === 'string' ? name.trim() : '';
      store.setFilters({ member });
      closeDrawer();
      if (member && !rt.split) store.setActiveTab('live');
      announce(member ? `Showing messages for ${member}.` : 'Showing all messages.');
    },
    setSearch(query) {
      store.setFilters({ search: typeof query === 'string' ? query : '' });
    },
    postMessage(text) {
      const body = typeof text === 'string' ? text.trim() : '';
      if (!body) return Promise.reject(new TypeError('The message is empty.'));
      return mutate('Cannot post', () => call('swarm_ui_post', { swarm_id: swarmArg(), text: body }));
    },
    addWorker(params = {}) {
      const { name, brief, n, tasks, model, fork, workspace, node, repo_root: repoRoot } = params;
      return mutate(
        'Cannot add worker',
        () => call('swarm_ui_add', { swarm_id: swarmArg(), name, brief, n, tasks, model, fork, workspace, node, repo_root: repoRoot }),
        () => `Added ${name || 'worker'}.`,
      );
    },
    async createSwarm({ title, repo_root: repoRoot } = {}) {
      const state = store.getState();
      const data = await mutate(
        'Cannot start swarm',
        () => call('swarm_ui_title', { swarm_id: state.hasSwarm ? state.activeSwarmId : undefined, title, repo_root: repoRoot }),
        state.hasSwarm ? 'Swarm updated.' : 'Swarm started.',
      );
      const newId = isPlainObject(data) && typeof data.swarm_id === 'string' ? data.swarm_id : null;
      if (newId && newId !== state.activeSwarmId) await actions.switchSwarm(newId);
      return data;
    },
    switchModel(memberName, model, reason) {
      return mutate(
        'Cannot switch model',
        () => call('swarm_ui_model', { swarm_id: swarmArg(), name: memberName, model, reason }),
        (data) => (isPlainObject(data) && typeof data.note === 'string' ? data.note : `Model set for ${memberName || 'swarm'}.`),
      );
    },
    killWorker(memberName, { all = false } = {}) {
      return mutate(
        'Cannot stop worker',
        () => call('swarm_ui_kill', { swarm_id: swarmArg(), name: all ? undefined : memberName, all: all || undefined }),
        all ? 'All workers killed.' : `Killed ${memberName}.`,
      );
    },
    async loadModels(search = '') {
      const query = typeof search === 'string' ? search.trim() : '';
      const cached = store.getState().modelsCache;
      if (!query && cached) return cached;
      const data = await call('swarm_ui_models', { search: query });
      const result = {
        default_model: isPlainObject(data) && typeof data.default_model === 'string' ? data.default_model : null,
        models: parseModelsRaw(data),
        raw: isPlainObject(data) && typeof data.raw === 'string' ? data.raw : typeof data === 'string' ? data : '',
      };
      if (!query) store.setState({ modelsCache: result });
      return result;
    },
    async openFile(filePath) {
      if (typeof filePath !== 'string' || !filePath.trim()) return false;
      const baseDir = store.getState().swarm?.repo_root || '';
      if (await bridge.openFileInAuxPane(filePath, { baseDir })) return true;
      const copied = await writeClipboard(filePath);
      notify({ message: copied ? 'Cannot open the file here. Path copied.' : 'Cannot open the file here.', kind: 'warn' });
      return false;
    },
    async copyText(text, label = 'Text') {
      const ok = await writeClipboard(String(text ?? ''));
      notify(ok ? { message: `${label} copied.`, kind: 'success', duration: 2000 } : { message: `Cannot copy ${label.toLowerCase()}.`, kind: 'error' });
      return ok;
    },
    confirm(opts = {}) {
      if (ui.confirm && typeof ui.confirm.confirm === 'function') return ui.confirm.confirm(opts);
      return Promise.resolve({ confirmed: false });
    },
    toast(opts) {
      notify(opts);
    },
  };

  // -------------------------------------------------------------------------
  // Mounts, listeners, start
  // -------------------------------------------------------------------------

  function mount(name, el, fn, ...args) {
    if (!el) return null;
    try {
      return fn(el, ...args) || null;
    } catch (err) {
      console.error(`${LOG} Cannot mount ${name}.`, err);
      return null;
    }
  }

  const deps = { store, actions };
  ui.toasts = mount('toasts', els.toasts, createToastManager);
  ui.confirm = mount('confirm dialog', els.confirm, mountConfirmDialog);
  ui.header = mount('header', els.header, mountHeaderNav, deps);
  ui.workers = mount('workers view', els.viewWorkers, mountWorkersView, deps);
  ui.feed = mount('board feed', els.feed, mountBoardFeed, deps);
  ui.composer = mount('board composer', els.composer, mountBoardComposer, deps);
  ui.drawer = mount('worker drawer', els.drawer, mountWorkerDrawer, deps);
  ui.spawn = mount('spawn dialog', els.spawn, mountSpawnDialog, deps);

  const unsubscribe = store.subscribe((next, prev) => {
    trackMessages(next, prev);
    scheduleRender();
  });

  on(doc, 'visibilitychange', () => {
    if (doc.hidden) {
      clearTimeout(rt.pollTimer);
      rt.pollTimer = 0;
    } else {
      schedulePoll(0);
      scheduleRender();
    }
  });

  on(els.drawer, 'close', () => {
    if (!els.drawer.open && store.getState().selectedWorker) store.setState({ selectedWorker: null });
  });

  on(doc, 'keydown', (event) => {
    if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
    if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== '/')) return;
    if (doc.querySelector('dialog[open]') || isEditable(deepActiveElement(doc))) return;
    const state = store.getState();
    switch (event.key) {
      case '1':
        actions.setTab('workers');
        break;
      case '2':
        actions.setTab('live');
        break;
      case '/': {
        if (!rt.split) store.setActiveTab('live');
        renderNow();
        const input = els.feed?.querySelector('.ps-search-input');
        if (!input) return;
        input.focus();
        break;
      }
      case 'r':
        actions.refresh();
        break;
      case 'n':
        actions.openSpawnDialog(state.hasSwarm ? 'worker' : 'swarm');
        break;
      default:
        return;
    }
    event.preventDefault();
  });

  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => measure());
    resizeObserver.observe(els.app);
  } else {
    on(doc.defaultView, 'resize', measure);
  }
  measure();
  renderNow();

  (async () => {
    try {
      await ensureBridge();
      if (!rt.hydrated) {
        await sync({ full: true });
      } else {
        const { pollEnabled } = store.getState();
        store.setState({ connected: true, pollStatus: pollEnabled ? 'live' : 'paused', lastSyncedAt: new Date().toISOString() });
      }
    } catch (err) {
      console.error(`${LOG} Start failed.`, err);
    }
    schedulePoll();
  })();

  function destroy() {
    if (rt.destroyed) return;
    rt.destroyed = true;
    clearTimeout(rt.pollTimer);
    clearTimeout(rt.announceTimer);
    cancelFrame();
    ctrl.abort();
    resizeObserver?.disconnect();
    unsubscribe();
    for (const view of Object.values(ui)) {
      try {
        view?.destroy?.();
      } catch (err) {
        console.error(`${LOG} View destroy failed.`, err);
      }
    }
  }

  return { store, actions, bridge, destroy };
}

let booted = null;

if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
  const boot = () => {
    if (booted || !document.getElementById('app')) return;
    try {
      booted = bootPanel(document);
    } catch (err) {
      console.error(`${LOG} Boot failed.`, err);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}
