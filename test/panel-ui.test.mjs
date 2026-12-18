/**
 * Pi Swarm side panel: UI unit tests and static CSP / accessibility audit.
 *
 * Covers (ui/CONTRACT.md):
 *  - section 4.2 ui/src/state/store.js
 *  - section 4.3 ui/src/utils/format.js (with a small DOM stub, no HTML parser)
 *  - sections 0, 2, 3: dist/panel.html, ui/index.template.html, ui/styles, ui/src
 *
 * node:test and node:assert/strict only. No network, no timers, no randomness.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABS, createStore } from '../ui/src/state/store.js';
import { mountHeaderNav } from '../ui/src/components/header-nav.js';
import * as format from '../ui/src/utils/format.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(ROOT, 'ui');
const UI_SRC_DIR = join(UI_DIR, 'src');
const STYLES_DIR = join(UI_DIR, 'styles');
const TEMPLATE_HTML = join(UI_DIR, 'index.template.html');
const TOKENS_CSS = join(STYLES_DIR, '01-tokens.css');
const DIST_HTML = join(ROOT, 'dist', 'panel.html');
const MAX_BUNDLE_BYTES = 1024 * 1024;
const ZERO_COUNTS = { active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };

/* ------------------------------------------------------------------ */
/* Minimal DOM stub                                                    */
/* ------------------------------------------------------------------ */

const forbidHtml = () => {
  throw new Error('Raw HTML sink used.');
};

class MockNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.childNodes = [];
    this.parentNode = null;
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  adopt(child) {
    const node = typeof child === 'string' ? new MockText(child) : child;
    assert.ok(node instanceof MockNode, 'DOM insert expects a node or string.');
    if (node.nodeType === 11) {
      const kids = node.childNodes.splice(0);
      for (const k of kids) k.parentNode = this;
      return kids;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    return [node];
  }
  appendChild(child) {
    this.childNodes.push(...this.adopt(child));
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  prepend(...nodes) {
    const added = nodes.flatMap((n) => this.adopt(n));
    this.childNodes.unshift(...added);
  }
  insertBefore(child, ref) {
    const added = this.adopt(child);
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(...added);
    else this.childNodes.splice(idx, 0, ...added);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value) {
    this.replaceChildren(new MockText(String(value ?? '')));
  }
}

class MockText extends MockNode {
  constructor(data) {
    super(3);
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
  set textContent(value) {
    this.data = String(value ?? '');
  }
  get nodeValue() {
    return this.data;
  }
}

const toCamel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

class MockElement extends MockNode {
  constructor(tag, namespaceURI = null) {
    super(1);
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this.namespaceURI = namespaceURI;
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.listeners = {};
    this.style = { setProperty() {}, removeProperty() {} };
    const el = this;
    const list = () => el.className.split(/\s+/).filter(Boolean);
    this.classList = {
      add: (...names) => {
        el.className = [...new Set([...list(), ...names])].join(' ');
      },
      remove: (...names) => {
        el.className = list().filter((c) => !names.includes(c)).join(' ');
      },
      contains: (n) => list().includes(n),
      toggle: (n, force) => {
        const on = force ?? !list().includes(n);
        if (on) el.classList.add(n);
        else el.classList.remove(n);
        return on;
      },
    };
  }
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const v = String(value);
    if (key === 'class') this.className = v;
    else if (key.startsWith('data-')) this.dataset[toCamel(key.slice(5))] = v;
    this.attributes.set(key, v);
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this.className || null;
    if (key.startsWith('data-')) return this.dataset[toCamel(key.slice(5))] ?? null;
    return this.attributes.get(key) ?? null;
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }
  removeAttribute(name) {
    const key = String(name).toLowerCase();
    if (key.startsWith('data-')) delete this.dataset[toCamel(key.slice(5))];
    this.attributes.delete(key);
  }
  toggleAttribute(name, force) {
    const on = force ?? !this.hasAttribute(name);
    if (on) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return on;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  dispatchEvent(event) {
    event.target ??= this;
    for (let node = this; node && !event.cancelBubble; node = node.parentNode) {
      event.currentTarget = node;
      for (const fn of node.listeners?.[event.type] ?? []) fn.call(node, event);
    }
    return !event.defaultPrevented;
  }
  click() {
    const event = {
      type: 'click',
      defaultPrevented: false,
      cancelBubble: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.cancelBubble = true;
      },
    };
    this.dispatchEvent(event);
    return event;
  }
  closest() {
    return null;
  }
  querySelectorAll(selector) {
    const attrMatch = /^\[([a-z0-9_-]+)="([^"]+)"\]$/i.exec(String(selector).trim());
    if (attrMatch) {
      return walk(this).filter((el) => el.getAttribute(attrMatch[1]) === attrMatch[2]);
    }
    return [];
  }
  set innerHTML(_v) {
    forbidHtml();
  }
  set outerHTML(_v) {
    forbidHtml();
  }
  insertAdjacentHTML() {
    forbidHtml();
  }
  setHTMLUnsafe() {
    forbidHtml();
  }
}

class MockFragment extends MockNode {
  constructor() {
    super(11);
  }
}

function installDocument() {
  const previous = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (data) => new MockText(data),
    createDocumentFragment: () => new MockFragment(),
    write: forbidHtml,
    writeln: forbidHtml,
  };
  return () => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  };
}

function walk(node, out = []) {
  for (const child of node.childNodes) {
    if (child.nodeType === 1) {
      out.push(child);
      walk(child, out);
    }
  }
  return out;
}

const byClass = (root, cls) => walk(root).filter((el) => el.classList.contains(cls));

/* ------------------------------------------------------------------ */
/* store.js                                                            */
/* ------------------------------------------------------------------ */

const MEMBERS = [
  { name: 'coordinator', model: 'coordinator', status: 'waiting', parent: null, workspace: 'inherit' },
  { name: 'alpha', model: 'acme/coder-pro:high', status: 'working', parent: 'coordinator', workspace: 'branch', activity: 'edit: src/a.mjs', idle_seconds: 3 },
  { name: 'alpha-helper', model: 'acme/coder-fast', status: 'working', parent: 'alpha', workspace: 'share' },
  { name: 'beta', model: 'openai/gpt-5.2', status: 'waiting', parent: 'coordinator', workspace: 'inherit', idle_seconds: 90 },
  { name: 'gamma', model: null, status: 'stopped', parent: 'coordinator', workspace: 'inherit' },
  { name: 'zeta', model: null, status: 'killed', parent: 'coordinator', workspace: 'branch' },
];
const COUNTS = { active: 4, working: 2, waiting: 1, stopped: 1, killed: 1 };

const post = (seq, agent = 'alpha', text = `message ${seq}`, extra = {}) => ({
  seq, agent, text, time: '2026-12-14T07:00:00Z', mentions: [], all: false, ...extra,
});

function snapshot({ id = 'sw-a', title = 'Swarm A', messages = [], head = null, delta = false, reset, members = MEMBERS, counts = COUNTS } = {}) {
  const headSeq = head ?? (messages.length ? messages[messages.length - 1].seq : 0);
  return {
    has_swarm: true,
    active_swarm_id: id,
    swarms: [{ swarm_id: id, title, repo_root: '/repo', updated_at: '2026-12-14T07:00:00Z', member_count: members.length - 1, active: true }],
    swarm: { swarm_id: id, title, repo_root: '/repo', default_model: '', head_seq: headSeq },
    members,
    counts,
    messages,
    messages_truncated: false,
    delta,
    ...(reset ? { reset: true } : {}),
    head_seq: headSeq,
    generated_at: '2026-12-14T07:00:01Z',
  };
}

const EMPTY_SNAPSHOT = {
  has_swarm: false, active_swarm_id: null, swarms: [], swarm: null, members: [], counts: { ...ZERO_COUNTS },
  messages: [], messages_truncated: false, delta: false, head_seq: 0, generated_at: '2026-12-14T07:00:00Z',
};

const seqs = (store) => store.getState().messages.map((m) => m.seq);

describe('store.js', () => {
  test('TABS is the frozen 2-tab layout', () => {
    assert.deepEqual([...TABS], ['workers', 'live']);
    assert.ok(Object.isFrozen(TABS));
  });

  test('initial state follows the contract shape', () => {
    const s = createStore().getState();
    assert.equal(s.connected, false);
    assert.equal(s.loading, true);
    assert.equal(s.error, null);
    assert.equal(s.activeTab, 'workers');
    assert.equal(s.pollEnabled, true);
    assert.equal(s.pollStatus, 'idle');
    assert.equal(s.hasSwarm, false);
    assert.equal(s.swarm, null);
    assert.equal(s.activeSwarmId, null);
    assert.deepEqual(s.swarms, []);
    assert.deepEqual(s.members, []);
    assert.deepEqual(s.messages, []);
    assert.deepEqual(s.counts, ZERO_COUNTS);
    assert.equal(s.headSeq, 0);
    assert.equal(s.lastSeenBoardSeq, 0);
    assert.deepEqual(s.filters, { search: '', member: '', showKilled: false });
    assert.equal(s.selectedWorker, null);
    assert.equal(s.modelsCache, null);
    assert.deepEqual(s.capabilities, { serverTools: true, message: false, updateModelContext: false, openLinks: false });
  });

  test('subscribe, unsubscribe, setState, and setActiveTab', () => {
    const store = createStore();
    const calls = [];
    const off = store.subscribe((next, prev) => calls.push([next.activeTab, prev.activeTab]));
    store.setState({ activeTab: 'workers' });
    assert.equal(calls.length, 0, 'An unchanged setState must not notify.');
    store.setActiveTab('live');
    store.setActiveTab('overview');
    store.setActiveTab('graph');
    assert.deepEqual(calls, [['live', 'workers']], 'Legacy tabs must be ignored.');
    off();
    store.setActiveTab('workers');
    assert.equal(calls.length, 1, 'Unsubscribed listeners must not run.');
    assert.equal(store.getState().activeTab, 'workers');
  });

  test('applySnapshot loads a full snapshot', () => {
    const store = createStore();
    assert.equal(store.applySnapshot(snapshot({ messages: [post(1), post(2), post(3)] })), true);
    const s = store.getState();
    assert.equal(s.loading, false);
    assert.equal(s.hasSwarm, true);
    assert.equal(s.activeSwarmId, 'sw-a');
    assert.equal(s.swarm.title, 'Swarm A');
    assert.equal(s.headSeq, 3);
    assert.deepEqual(seqs(store), [1, 2, 3]);
    assert.deepEqual(s.counts, COUNTS);
    assert.equal(s.members.length, MEMBERS.length);
    assert.equal(s.swarms.length, 1);
    const alpha = s.members.find((m) => m.name === 'alpha');
    assert.equal(alpha.workspace, 'branch');
    assert.equal(alpha.activity, 'edit: src/a.mjs');
    assert.equal(alpha.idle_seconds, 3);
  });

  test('applySnapshot merges deltas by seq and replaces on full or reset', () => {
    const store = createStore();
    store.applySnapshot(snapshot({ messages: [post(1), post(2), post(3)] }));
    store.applySnapshot(snapshot({ delta: true, messages: [post(3, 'alpha', 'edited'), post(4), post(5)] }));
    assert.deepEqual(seqs(store), [1, 2, 3, 4, 5]);
    assert.equal(store.getState().messages[2].text, 'edited', 'The incoming copy of a seq wins.');
    assert.equal(store.getState().headSeq, 5);

    store.applySnapshot(snapshot({ delta: true, messages: [post(2), post(1)] }));
    assert.deepEqual(seqs(store), [1, 2, 3, 4, 5], 'Duplicates must not be added.');

    const before = store.getState().messages;
    store.applySnapshot(snapshot({ delta: true, head: 5, messages: [] }));
    assert.equal(store.getState().messages, before, 'An empty delta keeps the same array.');

    store.applySnapshot(snapshot({ reset: true, messages: [post(1), post(2)] }));
    assert.deepEqual(seqs(store), [1, 2], 'reset: true replaces the list.');

    store.applySnapshot(snapshot({ messages: [post(7), post(8)] }));
    assert.deepEqual(seqs(store), [7, 8], 'A full snapshot replaces the list.');

    store.applySnapshot(snapshot({ delta: true, messages: [{ seq: 'x' }, null, post(9)] }));
    assert.deepEqual(seqs(store), [7, 8, 9], 'Malformed messages are dropped.');
  });

  test('a swarm switch resets selection, member filter, search, and messages', () => {
    const store = createStore();
    store.applySnapshot(snapshot({ messages: [post(1), post(2)] }));
    store.setState({ selectedWorker: 'alpha' });
    store.setFilters({ member: 'alpha', search: 'build', showKilled: true });

    store.applySnapshot(snapshot({ id: 'sw-b', title: 'Swarm B', delta: true, messages: [post(5, 'beta')] }));
    const s = store.getState();
    assert.equal(s.activeSwarmId, 'sw-b');
    assert.equal(s.swarm.title, 'Swarm B');
    assert.equal(s.selectedWorker, null);
    assert.equal(s.filters.member, '');
    assert.equal(s.filters.search, '');
    assert.equal(s.filters.showKilled, true, 'showKilled is a view preference and is kept.');
    assert.deepEqual(seqs(store), [5], 'A delta from another swarm must not merge into the old list.');
  });

  test('a has_swarm: false snapshot clears swarm data', () => {
    const store = createStore();
    store.applySnapshot(snapshot({ messages: [post(1)] }));
    store.applySnapshot(EMPTY_SNAPSHOT);
    const s = store.getState();
    assert.equal(s.hasSwarm, false);
    assert.equal(s.swarm, null);
    assert.equal(s.activeSwarmId, null);
    assert.deepEqual(s.messages, []);
    assert.deepEqual(s.members, []);
    assert.deepEqual(s.counts, ZERO_COUNTS);
    assert.equal(s.headSeq, 0);
    assert.equal(s.loading, false);
  });

  test('selectFilteredMessages matches sender, mentions, @all, and search', () => {
    const store = createStore();
    store.applySnapshot(snapshot({
      messages: [
        post(1, 'coordinator', '@all Kickoff', { all: true }),
        post(2, 'alpha', 'Edited src/panel-state.mjs'),
        post(3, 'beta', '@alpha please run the Build', { mentions: ['alpha'] }),
        post(4, 'beta', 'Unrelated note'),
        post(5, 'gamma', 'Build passed'),
      ],
    }));
    assert.equal(store.selectFilteredMessages().length, 5);

    store.setFilters({ member: 'alpha' });
    assert.deepEqual(store.selectFilteredMessages().map((m) => m.seq), [1, 2, 3]);

    store.setFilters({ member: '', search: 'BUILD' });
    assert.deepEqual(store.selectFilteredMessages().map((m) => m.seq), [3, 5], 'Search is case-insensitive.');

    store.setFilters({ search: 'gamma' });
    assert.deepEqual(store.selectFilteredMessages().map((m) => m.seq), [5], 'Search also matches the sender.');

    store.setFilters({ member: 'alpha', search: 'build' });
    assert.deepEqual(store.selectFilteredMessages().map((m) => m.seq), [3]);

    const first = store.selectFilteredMessages();
    assert.equal(store.selectFilteredMessages(), first, 'The selector is memoized.');

    store.setFilters({ member: '', search: '' });
    assert.equal(store.selectFilteredMessages(), store.getState().messages);
  });

  test('selectActiveMembers and selectKilledMembers exclude the coordinator', () => {
    const store = createStore();
    store.applySnapshot(snapshot());
    assert.deepEqual(store.selectActiveMembers().map((m) => m.name), ['alpha', 'alpha-helper', 'beta', 'gamma']);
    assert.deepEqual(store.selectKilledMembers().map((m) => m.name), ['zeta']);
    assert.equal(store.selectActiveMembers(), store.selectActiveMembers(), 'The selector is memoized.');
  });

  test('selectUnreadBoardCount tracks posts the user has not seen on the live tab', () => {
    const store = createStore();
    store.setActiveTab('workers');
    store.applySnapshot(snapshot({ messages: [post(1), post(2)] }));
    assert.equal(store.selectUnreadBoardCount(), 0, 'The first load counts as seen.');

    store.applySnapshot(snapshot({ delta: true, messages: [post(3), post(4)] }));
    assert.equal(store.selectUnreadBoardCount(), 2);

    store.setActiveTab('live');
    assert.equal(store.getState().lastSeenBoardSeq, 4);
    assert.equal(store.selectUnreadBoardCount(), 0);

    store.applySnapshot(snapshot({ delta: true, messages: [post(5)] }));
    assert.equal(store.selectUnreadBoardCount(), 0, 'New posts on the live tab are seen at once.');
  });

  test('header-nav switches between title text (1 swarm) and select switcher (2+ swarms)', () => {
    const restore = installDocument();
    try {
      const container = globalThis.document.createElement('header');
      const store = createStore();
      const switched = [];
      const nav = mountHeaderNav(container, {
        store,
        actions: {
          togglePoll() {},
          setTab() {},
          openSpawnDialog() {},
          refresh() {},
          switchSwarm: (id) => switched.push(id),
        },
      });

      const titleEl = byClass(container, 'ps-swarm-title')[0];
      const selectEl = byClass(container, 'ps-swarm-select')[0];
      assert.ok(titleEl && selectEl);

      // Single swarm: static title shown, switcher hidden.
      store.applySnapshot(snapshot({ id: 'sw-a', title: 'Swarm A' }));
      nav.update(store.getState());
      assert.equal(titleEl.hidden, false);
      assert.equal(selectEl.hidden, true);
      assert.equal(titleEl.textContent, 'Swarm A');

      // Multiple concurrent swarms: switcher shown with all swarms, selecting triggers switchSwarm.
      const multiSnap = snapshot({ id: 'sw-a', title: 'Swarm A' });
      multiSnap.swarms = [
        { swarm_id: 'sw-a', title: 'Swarm A', repo_root: '/repo', updated_at: '2026-12-14T07:00:00Z', member_count: 3, active_workers: 2, working_workers: 1, active: true },
        { swarm_id: 'sw-b', title: 'Swarm B', repo_root: '/repo', updated_at: '2026-12-14T07:01:00Z', member_count: 2, active_workers: 0, working_workers: 0, active: false },
      ];
      store.applySnapshot(multiSnap);
      nav.update(store.getState());
      assert.equal(titleEl.hidden, true);
      assert.equal(selectEl.hidden, false);
      assert.equal(selectEl.children.length, 2);
      assert.equal(selectEl.children[0].textContent, 'Swarm A (1 working)');
      assert.equal(selectEl.children[1].textContent, 'Swarm B (done)');

      selectEl.value = 'sw-b';
      selectEl.dispatchEvent({ type: 'change', cancelBubble: false, defaultPrevented: false });
      assert.deepEqual(switched, ['sw-b']);
      nav.destroy();
    } finally {
      restore();
    }
  });
});

/* ------------------------------------------------------------------ */
/* format.js                                                           */
/* ------------------------------------------------------------------ */

describe('format.js', () => {
  let restore = null;
  before(() => {
    restore = installDocument();
  });
  after(() => restore?.());

  const render = (text, opts) => format.renderSafeMessageBody(text, opts);

  test('exports the contract functions', () => {
    for (const name of ['formatRelativeTime', 'formatShortTime', 'formatIdle', 'shortModel', 'truncateMiddle', 'parseModelsRaw', 'renderSafeMessageBody']) {
      assert.equal(typeof format[name], 'function', `format.js must export ${name}().`);
    }
  });

  test('formatRelativeTime', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const f = format.formatRelativeTime;
    assert.equal(f('not a date', now), '');
    assert.equal(f(null, now), '');
    assert.match(f('2026-12-14T11:59:50Z', now), /now/i);
    assert.match(f('2026-12-14T11:55:00Z', now), /5\s?m(?:in)?.* ago/);
    assert.match(f('2026-12-14T09:00:00Z', now), /3\s?h.* ago/);
  });

  test('formatIdle', () => {
    const f = format.formatIdle;
    assert.equal(f(14), '14s');
    assert.equal(f(130), '2m 10s');
    assert.match(f(3725), /^1h\s?2m/);
    assert.equal(f(null), '');
    assert.equal(f(undefined), '');
    assert.equal(f(Number.NaN), '');
    assert.equal(f('abc'), '');
  });

  test('shortModel', () => {
    const f = format.shortModel;
    assert.equal(f('acme/coder-pro:high'), 'coder-pro:high');
    assert.equal(f('acme/coder-pro'), 'coder-pro');
    assert.equal(f('openai/gpt-5.2'), 'gpt-5.2');
    assert.equal(f('smart'), 'smart');
    assert.equal(f('default'), 'default');
    assert.equal(f('default:high'), 'default:high');
    assert.equal(f(null), 'default');
    assert.equal(f(''), 'default');
  });

  test('truncateMiddle', () => {
    const f = format.truncateMiddle;
    assert.equal(f('short'), 'short');
    assert.equal(f(null), '');
    const long = `/home/ci/git/pi-swarm/.pi-swarm/worktrees/${'x'.repeat(60)}/main.js`;
    const out = f(long);
    assert.equal(Array.from(out).length, 44, 'The default max length is 44.');
    assert.ok(out.includes('\u2026'));
    assert.ok(out.endsWith('main.js'), 'The end of the string is kept.');
    assert.equal(Array.from(f(long, 20)).length, 20);
    const astral = '\u{1D400}'.repeat(30);
    const cut = f(astral, 9);
    assert.equal(Array.from(cut).length, 9);
    assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'Surrogate pairs must not be split.');
  });

  test('parseModelsRaw', () => {
    const f = format.parseModelsRaw;
    const table = 'provider  model            context  max-out  thinking  images\nacme      coder-pro        1M       64K      yes       yes\nopenai    gpt-5            400K     32K      yes       yes\n';
    assert.deepEqual(f(table), ['acme/coder-pro', 'openai/gpt-5']);
    assert.deepEqual(f({ raw: table }), ['acme/coder-pro', 'openai/gpt-5']);
    assert.deepEqual(f('acme/coder-pro\nacme/coder-fast\nacme/coder-pro'), ['acme/coder-pro', 'acme/coder-fast']);
    assert.deepEqual(f('["a/b", "c/d"]'), ['a/b', 'c/d']);
    assert.deepEqual(f(''), []);
    assert.deepEqual(f(null), []);
    assert.deepEqual(f('No models found'), []);
  });

  test('renderSafeMessageBody keeps untrusted HTML as text', () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(1)</script> [x](javascript:alert(1)) <a href="javascript:1">y</a>';
    const frag = render(evil, { knownMembers: ['alpha'] });
    assert.equal(frag.nodeType, 11, 'It must return a DocumentFragment.');
    const els = walk(frag);
    for (const el of els) {
      assert.ok(!['IMG', 'SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'STYLE', 'LINK'].includes(el.tagName), `Unsafe <${el.tagName}> created.`);
      for (const name of el.attributes.keys()) assert.ok(!name.startsWith('on'), `Inline handler attribute ${name}.`);
      const href = el.getAttribute('href') ?? el.href;
      if (href) assert.doesNotMatch(String(href), /^\s*javascript:/i);
    }
    assert.ok(frag.textContent.includes('<img src=x onerror=alert(1)>'), 'Markup must stay visible as text.');
    assert.ok(frag.textContent.includes('<script>'));
  });

  test('renderSafeMessageBody renders Markdown headings, lists, and paragraphs', () => {
    const frag = render('# Plan\n## Next steps\nIntro line.\n\n- one\n- two\n- three\n\n1. first\n2. second\n\nClosing line.');
    const headings = byClass(frag, 'ps-md-heading');
    assert.deepEqual(headings.map((h) => h.textContent.trim()), ['Plan', 'Next steps']);
    for (const h of headings) assert.match(h.tagName, /^H[1-6]$/);
    assert.ok(!frag.textContent.includes('# Plan'), 'Heading markers must not show.');

    const lists = byClass(frag, 'ps-md-list');
    assert.equal(lists.length, 2);
    assert.ok(['UL', 'OL'].includes(lists[0].tagName));
    assert.deepEqual(lists[0].children.map((li) => li.textContent.trim()), ['one', 'two', 'three']);
    for (const li of lists[0].children) assert.equal(li.tagName, 'LI');
    assert.deepEqual(lists[1].children.map((li) => li.textContent.trim()), ['first', 'second']);

    const paragraphs = byClass(frag, 'ps-md-p');
    assert.ok(paragraphs.some((p) => p.textContent.includes('Intro line.')));
    assert.ok(paragraphs.some((p) => p.textContent.includes('Closing line.')));
  });

  test('renderSafeMessageBody renders fenced code blocks with a copy button', () => {
    const copied = [];
    const code = 'const a = "<b>";\n@alpha see src/a.mjs';
    const frag = render(`Before\n\n\`\`\`js\n${code}\n\`\`\`\nAfter`, {
      knownMembers: ['alpha'],
      onMentionClick() {},
      onFileClick() {},
      onCopyCode: (text) => copied.push(text),
    });
    const blocks = byClass(frag, 'ps-md-codeblock');
    assert.equal(blocks.length, 1);
    const codeEl = byClass(blocks[0], 'ps-md-code')[0] ?? walk(blocks[0]).find((el) => el.tagName === 'CODE');
    assert.ok(codeEl, 'The block must contain a code element.');
    assert.equal(codeEl.textContent, code);
    assert.equal(byClass(blocks[0], 'ps-mention').length, 0, 'No mentions inside code.');
    assert.equal(byClass(blocks[0], 'ps-file-link').length, 0, 'No file links inside code.');

    const copy = byClass(blocks[0], 'ps-md-code-copy')[0];
    assert.ok(copy, 'The block must have a copy button.');
    assert.equal(copy.tagName, 'BUTTON');
    copy.click();
    assert.deepEqual(copied, [code]);
    assert.ok(frag.textContent.includes('Before') && frag.textContent.includes('After'));
  });

  test('renderSafeMessageBody makes known @mentions clickable', () => {
    const clicks = [];
    const frag = render('@alpha and @beta, ask @nobody. @all', {
      knownMembers: ['alpha', 'beta'],
      onMentionClick: (name) => clicks.push(name),
    });
    const mentions = byClass(frag, 'ps-mention');
    const names = mentions.map((el) => el.dataset.mention);
    assert.ok(names.includes('alpha') && names.includes('beta'));
    assert.ok(!names.includes('nobody'), 'Unknown names are not mentions.');
    const alpha = mentions.find((el) => el.dataset.mention === 'alpha');
    assert.equal(alpha.tagName, 'BUTTON');
    assert.equal(alpha.textContent, '@alpha');
    alpha.click();
    assert.equal(clicks[0], 'alpha');
    assert.ok(frag.textContent.includes('@nobody'));
  });

  test('renderSafeMessageBody makes file paths clickable', () => {
    const opened = [];
    const frag = render('See src/panel-state.mjs and ui/styles/03-panel.css.', { onFileClick: (p) => opened.push(p) });
    const links = byClass(frag, 'ps-file-link');
    assert.deepEqual(links.map((el) => el.textContent), ['src/panel-state.mjs', 'ui/styles/03-panel.css']);
    links[0].click();
    assert.equal(opened[0], 'src/panel-state.mjs');
    assert.ok(frag.textContent.endsWith('03-panel.css.'), 'Trailing punctuation stays as text.');
  });

  test('renderSafeMessageBody highlights search matches with <mark>', () => {
    const frag = render('Run the Build, then build again.', { searchQuery: 'build' });
    const marks = walk(frag).filter((el) => el.tagName === 'MARK');
    assert.deepEqual(marks.map((m) => m.textContent), ['Build', 'build']);
    for (const m of marks) assert.ok(m.classList.contains('ps-search-mark'));
    assert.equal(frag.textContent, 'Run the Build, then build again.');
    assert.doesNotThrow(() => render('a+b (c', { searchQuery: '(c' }), 'Regex characters in the query are literal.');
  });

  test('renderSafeMessageBody uses contract class names for long input', () => {
    const frag = render(`${'word '.repeat(40000)}end`);
    const paragraphs = walk(frag).filter((el) => el.tagName === 'P');
    assert.ok(paragraphs.length > 0);
    for (const p of paragraphs) assert.ok(p.classList.contains('ps-md-p'), `Paragraph class "${p.className}" must include ps-md-p.`);
    assert.equal(walk(frag).filter((el) => el.classList.contains('ps-msg-p')).length, 0, 'Legacy ps-msg-p class must be gone.');
  });
});

/* ------------------------------------------------------------------ */
/* Static CSP, accessibility, and cleanliness audit                    */
/* ------------------------------------------------------------------ */

function listFiles(dir, exts) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, exts));
    else if (!exts || exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

const stripJsComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');
const hasDist = existsSync(DIST_HTML);
const skipDist = hasDist ? false : 'dist/panel.html not built (run npm run build:ui)';
const template = readFileSync(TEMPLATE_HTML, 'utf8');
const dist = hasDist ? readFileSync(DIST_HTML, 'utf8') : '';
const cssFiles = listFiles(STYLES_DIR, ['.css']);
const css = cssFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
const uiSources = listFiles(UI_SRC_DIR, ['.js', '.mjs']);

/** Return the opening tag that carries id="...", or null. */
function tagById(markup, id) {
  const m = markup.match(new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`, 'i'));
  return m ? m[0] : null;
}

function assertShell(markup, label) {
  assert.match(markup, /<html[^>]*\blang="en"/, `${label}: <html lang="en">`);
  assert.match(markup, /<meta[^>]*name="color-scheme"[^>]*content="light dark"/, `${label}: color-scheme meta`);
  assert.match(markup, /<a[^>]*class="skip-link"[^>]*href="#panel-main"|<a[^>]*href="#panel-main"[^>]*class="skip-link"/, `${label}: skip link`);
  const expect = (id, ...patterns) => {
    const tag = tagById(markup, id);
    assert.ok(tag, `${label}: #${id} must exist.`);
    for (const p of patterns) assert.match(tag, p, `${label}: #${id} must match ${p}.`);
  };
  expect('app', /class="[^"]*\bpanel-shell\b/);
  expect('panel-header', /^<header\b/);
  expect('panel-main', /^<main\b/, /tabindex="-1"/);
  expect('view-live', /role="tabpanel"/, /aria-labelledby="tab-live"/);
  expect('view-workers', /role="tabpanel"/, /aria-labelledby="tab-workers"/);
  expect('board-feed-root');
  expect('board-composer-root');
  for (const id of ['worker-drawer-dialog', 'spawn-dialog', 'confirm-dialog']) {
    expect(id, /^<dialog\b/, /closedby="any"/, /aria-labelledby="[a-z-]+-title"/);
  }
  expect('toast-region', /popover="manual"/, /aria-live="polite"/);
  expect('sr-announcer', /aria-live="polite"/);
  for (const legacy of ['overview', 'board', 'graph', 'diffs']) {
    assert.equal(tagById(markup, `view-${legacy}`), null, `${label}: legacy #view-${legacy} must be gone.`);
  }
}

function assertNoExternalLoads(markup, label) {
  const withoutScript = markup.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  assert.doesNotMatch(markup, /<script\b[^>]*\bsrc\s*=/i, `${label}: external script`);
  assert.doesNotMatch(withoutScript, /<link\b[^>]*\brel\s*=\s*["']?(?:stylesheet|preload|modulepreload|import)/i, `${label}: external link`);
  assert.doesNotMatch(withoutScript, /@import\b/i, `${label}: CSS @import`);
  assert.doesNotMatch(withoutScript, /url\(\s*["']?(?:https?:)?\/\//i, `${label}: remote url()`);
  assert.doesNotMatch(withoutScript, /<(?:iframe|object|embed)\b/i, `${label}: embedded frame`);
}

// Emoji code points: default emoji presentation, the main pictograph blocks,
// and any pictograph forced to emoji style with U+FE0F.
const EMOJI_RE = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F000}-\u{1FAFF}]/u;

describe('static CSP, accessibility, and cleanliness audit', () => {
  test('ui/index.template.html follows the DOM shell contract', () => {
    assertShell(template, 'template');
    assert.ok(template.includes('<!-- INLINE_STYLES -->'));
    assert.ok(template.includes('<!-- INLINE_SCRIPT -->'));
    assertNoExternalLoads(template, 'template');
  });

  test('dist/panel.html is self-contained and keeps the shell', { skip: skipDist }, () => {
    assertShell(dist, 'dist');
    assertNoExternalLoads(dist, 'dist');
    assert.ok(!dist.includes('<!-- INLINE_STYLES -->') && !dist.includes('<!-- INLINE_SCRIPT -->'), 'Build markers must be replaced.');
    const styleStart = dist.indexOf('<style>');
    const styleEnd = dist.indexOf('</style>', styleStart);
    assert.ok(styleStart !== -1 && styleEnd > styleStart + 10, 'Styles must be inlined.');
    const scriptStart = dist.indexOf('<script>');
    const scriptEnd = dist.lastIndexOf('</script>');
    assert.ok(scriptStart !== -1 && scriptEnd > scriptStart + 10, 'Script must be inlined.');
    assert.doesNotMatch(dist, /\blocalStorage\b/, 'dist uses localStorage');
    assert.doesNotMatch(dist, /\bsessionStorage\b/, 'dist uses sessionStorage');
    assert.match(dist, /jitless\s*=\s*!0|jitless\s*:\s*!0|jitless\s*=\s*true|jitless\s*:\s*true/, 'dist must disable zod JIT for the CSP.');
  });

  test('dist/panel.html is smaller than 1 MiB', { skip: skipDist }, () => {
    const size = statSync(DIST_HTML).size;
    assert.ok(size < MAX_BUNDLE_BYTES, `dist/panel.html is ${size} bytes; limit is ${MAX_BUNDLE_BYTES}.`);
  });

  test('ui/src uses no storage, eval, network, or raw HTML sinks', () => {
    assert.ok(uiSources.length > 0, 'ui/src must contain modules.');
    const banned = [
      [/\blocalStorage\b/, 'localStorage'],
      [/\bsessionStorage\b/, 'sessionStorage'],
      [/\bindexedDB\b/, 'indexedDB'],
      [/\bdocument\.cookie\b/, 'document.cookie'],
      [/(?<![\w.$])eval\s*\(/, 'eval('],
      [/\bnew\s+Function\s*\(/, 'new Function('],
      [/(?<![\w.$])fetch\s*\(/, 'fetch('],
      [/\bnew\s+(?:WebSocket|EventSource)\b/, 'WebSocket / EventSource'],
      [/\.(?:innerHTML|outerHTML)\s*\+?=/, 'innerHTML / outerHTML assignment'],
      [/\binsertAdjacentHTML\b/, 'insertAdjacentHTML'],
      [/\bdocument\.write(?:ln)?\s*\(/, 'document.write'],
      [/\bsetHTMLUnsafe\b/, 'setHTMLUnsafe'],
    ];
    for (const file of uiSources) {
      const src = stripJsComments(readFileSync(file, 'utf8'));
      for (const [re, label] of banned) assert.doesNotMatch(src, re, `${relative(ROOT, file)} uses ${label}.`);
    }
  });

  test('CSS uses the layer order and Antigravity host variables with fallbacks', () => {
    assert.ok(cssFiles.length > 0, 'ui/styles must contain CSS.');
    const firstLine = readFileSync(TOKENS_CSS, 'utf8').split(/\r?\n/).find((l) => l.trim());
    assert.equal(firstLine.trim(), '@layer reset, tokens, layout, components, views, utilities;');
    for (const v of ['--color-background-primary', '--color-text-primary', '--color-border-primary', '--color-ring-primary', '--font-sans']) {
      assert.match(css, new RegExp(`var\\(\\s*${v}\\s*,`), `${v} must have a fallback.`);
    }
    assert.match(css, /light-dark\(/);
    assert.match(css, /prefers-color-scheme:\s*dark/);
    assert.match(css, /container-type:\s*inline-size/);
    assert.match(css, /@container[^{]*760px/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.doesNotMatch(css, /@import\b/);
    assert.doesNotMatch(css, /url\(\s*["']?(?:https?:)?\/\//i);
  });

  test('ui/ and the preview host contain no Unicode emojis', () => {
    const files = [
      ...listFiles(UI_DIR, ['.js', '.mjs', '.css', '.html', '.md']),
      join(ROOT, 'scripts', 'preview-panel.mjs'),
    ].filter((f) => existsSync(f));
    assert.ok(files.length > 0);
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        assert.doesNotMatch(line, EMOJI_RE, `${relative(ROOT, file)}:${i + 1} contains an emoji.`);
      });
    }
  });
});
