/**
 * Board feed view: compact roster strip, slim toolbar, and the live message stream.
 *
 * Contract: ui/CONTRACT.md 4.5
 *   mountBoardFeed(container, { store, actions }) -> { update(state), destroy() }
 *
 * - Keyed, incremental reconcile by `seq` (nodes are reused, not rebuilt).
 * - Consecutive posts from one agent within 2 minutes are grouped.
 * - Long posts fold behind "Show more" (expanded seqs live in a local Set).
 * - Auto-scroll only when the reader is already near the bottom; otherwise a
 *   "Jump to latest" pill appears.
 *
 * Security: DOM is built with createElement/textContent only. Message text goes
 * through renderSafeMessageBody.
 */
import { formatRelativeTime, formatShortTime, renderSafeMessageBody } from '../utils/format.js';
import { announce } from '../utils/a11y.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GROUP_WINDOW_MS = 2 * 60 * 1000;
const CLAMP_CHARS = 650;
const CLAMP_LINES = 10;
const NEAR_BOTTOM_PX = 48;
const SEARCH_DEBOUNCE_MS = 180;
const TIME_REFRESH_MS = 30000;
const STATUSES = new Set(['working', 'waiting', 'stopped', 'killed']);
const ICON_ARROW_DOWN = 'M8 2.5v11M3.5 9 8 13.5 12.5 9';
const ICON_CLOSE = 'M4.5 4.5l7 7M11.5 4.5l-7 7';
const ICON_SEARCH = 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM10.7 10.7 14 14';

let instanceCounter = 0;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function el(tag, className = '', text = null, attrs = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === false || value === null || value === undefined) continue;
      node.setAttribute(name, value === true ? '' : String(value));
    }
  }
  return node;
}

function icon(pathD, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'ps-icon');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', pathD);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

const timeMs = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : NaN; };
const isSystem = (msg) => String(msg?.agent || '').toLowerCase() === 'system';
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const truncateEnd = (s, max) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const safe = (fn, fallback = '') => { try { return fn(); } catch { return fallback; } };
const relTime = (iso) => (iso ? safe(() => formatRelativeTime(iso)) : '');
const absTime = (iso) => (iso ? safe(() => formatShortTime(iso)) : '');

function isLong(text) {
  const s = String(text ?? '');
  if (s.length > CLAMP_CHARS) return true;
  let lines = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) {
    if (++lines > CLAMP_LINES) return true;
  }
  return false;
}

function selectMessages(store, state) {
  if (typeof store?.selectFilteredMessages === 'function') return store.selectFilteredMessages() || [];
  const all = Array.isArray(state.messages) ? state.messages : [];
  const member = state.filters?.member || '';
  const q = String(state.filters?.search || '').trim().toLowerCase();
  return all.filter((m) => {
    if (member && m.agent !== member && !m.all && !(Array.isArray(m.mentions) && m.mentions.includes(member))) return false;
    if (q && !String(m.text ?? '').toLowerCase().includes(q) && !String(m.agent ?? '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function selectActive(store, state) {
  if (typeof store?.selectActiveMembers === 'function') return store.selectActiveMembers() || [];
  const members = Array.isArray(state.members) ? state.members : [];
  return members.filter((m) => m && m.name && m.name !== 'coordinator' && m.status !== 'killed');
}

/* ------------------------------------------------------------------ */
/* Mount                                                               */
/* ------------------------------------------------------------------ */

export function mountBoardFeed(container, { store, actions } = {}) {
  if (!container) throw new Error('mountBoardFeed: container is required.');
  const act = actions || {};
  const uid = `ps-board-${++instanceCounter}`;

  function call(name, ...args) {
    const fn = act[name];
    if (typeof fn !== 'function') return undefined;
    try {
      const result = fn(...args);
      if (result && typeof result.catch === 'function') result.catch((err) => console.error(`[pi-swarm] ${name} failed.`, err));
      return result;
    } catch (err) {
      console.error(`[pi-swarm] ${name} failed.`, err);
      return undefined;
    }
  }

  /* ---------- DOM ---------- */
  const roster = el('nav', 'ps-roster-strip', null, { 'aria-label': 'Active workers' });
  roster.hidden = true;

  const toolbar = el('div', 'ps-board-toolbar');
  const countEl = el('span', 'ps-board-count');
  const pills = el('div', 'ps-filter-pills');
  const memberPill = el('span', 'ps-pill');
  const memberPillLabel = el('span', 'ps-pill-label');
  const memberPillClear = el('button', 'ps-pill-clear', null, { type: 'button', title: 'Clear filter' });
  memberPillClear.append(icon(ICON_CLOSE, 12));
  memberPill.append(memberPillLabel, memberPillClear);
  pills.append(memberPill);
  pills.hidden = true;

  const searchId = `${uid}-search`;
  const searchWrap = el('div', 'ps-search-wrap', null, { role: 'search' });
  const searchInput = el('input', 'ps-input ps-search-input', null, {
    id: searchId,
    type: 'search',
    placeholder: 'Filter messages...',
    autocomplete: 'off',
    spellcheck: 'false',
    enterkeyhint: 'search',
    'data-shortcut': 'search',
  });
  searchWrap.append(el('label', 'sr-only', 'Filter messages', { for: searchId }), icon(ICON_SEARCH), searchInput);
  toolbar.append(countEl, pills, searchWrap);

  const stream = el('div', 'ps-board-stream', null, {
    id: `${uid}-stream`,
    role: 'log',
    'aria-live': 'off', // new posts are announced explicitly, so rebuilds stay silent
    'aria-label': 'Board messages',
    tabindex: '0',
  });
  stream.style.overflowAnchor = 'none';
  const list = el('div', 'ps-board-list');
  const emptyEl = el('div', 'ps-empty ps-board-empty');
  emptyEl.hidden = true;
  stream.append(list, emptyEl);

  const jumpBtn = el('button', 'ps-btn ps-btn--sm ps-jump-latest', null, { type: 'button', 'aria-controls': stream.id });
  const jumpCount = el('span', 'ps-jump-count');
  jumpBtn.append(icon(ICON_ARROW_DOWN), el('span', '', 'Jump to latest'), jumpCount);
  jumpBtn.hidden = true;

  container.classList.add('ps-board-feed');
  container.replaceChildren(roster, toolbar, stream, jumpBtn);

  /* ---------- Local state ---------- */
  let state = null;
  let destroyed = false;
  let pinned = true;
  let unseen = 0;
  let firstPaint = true;
  let lastSwarmId;
  let lastFilterKey = null;
  let lastTailSeq = 0;
  let rosterKey = null;
  let emptyKey = null;
  let membersKey = null;
  let knownMembers = ['coordinator'];
  let memberLookup = new Map();
  let currentQuery = '';
  let searchTimer = 0;
  let scrollRaf = 0;
  const expanded = new Set();
  /** @type {Map<number, { node: HTMLElement, sig: string, msg: object, timeEl: HTMLElement|null }>} */
  const rendered = new Map();

  /* ---------- Body callbacks ---------- */
  const onMentionClick = (name) => {
    const n = String(name || '');
    if (!n || n.toLowerCase() === 'all') return;
    const member = memberLookup.get(n.toLowerCase());
    if (member) call('openWorkerDrawer', member);
    else call('filterByMember', n);
  };
  const onFileClick = (path) => { if (path) call('openFile', String(path)); };
  const onCopyCode = (code) => call('copyText', String(code ?? ''), 'Code');

  /* ---------- Scroll ---------- */
  const reduceMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const distanceFromBottom = () => stream.scrollHeight - stream.scrollTop - stream.clientHeight;
  const stickToBottom = () => { if (stream.clientHeight > 0) stream.scrollTop = stream.scrollHeight; };

  function renderJump() {
    const show = !pinned && unseen > 0;
    jumpBtn.hidden = !show;
    jumpCount.textContent = show ? `${unseen} new` : '';
    jumpBtn.setAttribute('aria-label', show ? `Jump to latest, ${plural(unseen, 'new message')}` : 'Jump to latest');
  }

  function scrollToLatest(smooth) {
    pinned = true;
    unseen = 0;
    renderJump();
    if (smooth && !reduceMotion()) stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' });
    else stickToBottom();
  }

  function onScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (destroyed || stream.clientHeight === 0) return;
      pinned = distanceFromBottom() <= NEAR_BOTTOM_PX;
      if (pinned) unseen = 0;
      renderJump();
    });
  }

  // Keep the newest post in view when the stream resizes (tab switch, composer growth).
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (pinned) stickToBottom(); })
    : null;
  resizeObserver?.observe(stream);

  /* ---------- Search & filters ---------- */
  function setSearch(query) {
    if (typeof act.setSearch === 'function') call('setSearch', query);
    else if (typeof store?.setFilters === 'function') store.setFilters({ search: query });
  }

  function clearAllFilters() {
    clearTimeout(searchTimer);
    searchInput.value = '';
    call('filterByMember', '');
    setSearch('');
    announce('Filters cleared.');
  }

  function onSearchInput() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (!destroyed) setSearch(searchInput.value); }, SEARCH_DEBOUNCE_MS);
  }

  function onSearchKey(event) {
    if (event.key === 'Enter') {
      clearTimeout(searchTimer);
      setSearch(searchInput.value);
    } else if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(searchTimer);
      searchInput.value = '';
      setSearch('');
    }
  }

  const onClearMember = () => { call('filterByMember', ''); searchInput.focus(); };
  const onJump = () => scrollToLatest(true);

  searchInput.addEventListener('input', onSearchInput);
  searchInput.addEventListener('keydown', onSearchKey);
  memberPillClear.addEventListener('click', onClearMember);
  jumpBtn.addEventListener('click', onJump);
  stream.addEventListener('scroll', onScroll, { passive: true });

  /* ---------- Members ---------- */
  function refreshMembers(s) {
    const names = (Array.isArray(s.members) ? s.members : []).map((m) => String(m?.name || '')).filter(Boolean);
    const key = names.join('\n');
    if (key === membersKey) return;
    membersKey = key;
    memberLookup = new Map(names.filter((n) => n !== 'coordinator').map((n) => [n.toLowerCase(), n]));
    knownMembers = [...new Set(['coordinator', ...names])];
  }

  function buildChip(member, activeFilter) {
    const status = STATUSES.has(member.status) ? member.status : 'waiting';
    const activity = status === 'working' ? oneLine(member.activity) : '';
    const isActive = activeFilter === member.name;
    const chip = el('button', `ps-worker-chip${isActive ? ' is-active' : ''}`, null, {
      type: 'button',
      'data-member': member.name,
      title: [member.name, status, activity].filter(Boolean).join(' - '),
      'aria-label': `${member.name}, ${status}${activity ? `, ${activity}` : ''}. Open details.`,
      'aria-current': isActive ? 'true' : null,
    });
    chip.append(el('span', `ps-dot ps-dot--${status}`, null, { 'aria-hidden': 'true' }), el('span', 'ps-chip-name', member.name));
    if (activity) chip.append(el('span', 'ps-chip-activity', truncateEnd(activity, 32), { 'aria-hidden': 'true' }));
    chip.addEventListener('click', () => call('openWorkerDrawer', member.name));
    return chip;
  }

  function renderRoster(s) {
    const members = s.hasSwarm ? selectActive(store, s) : [];
    const activeFilter = s.filters?.member || '';
    const key = `${activeFilter}#${members.map((m) => `${m.name}|${m.status}|${m.status === 'working' ? oneLine(m.activity) : ''}`).join('\n')}`;
    if (key === rosterKey) return;
    rosterKey = key;
    const focusedName = roster.contains(document.activeElement) ? document.activeElement.dataset.member : null;
    roster.replaceChildren(...members.map((m) => buildChip(m, activeFilter)));
    roster.hidden = members.length === 0;
    if (focusedName) {
      for (const chip of roster.children) if (chip.dataset.member === focusedName) chip.focus({ preventScroll: true });
    }
  }

  /* ---------- Toolbar ---------- */
  function renderToolbar(s, shown, total) {
    countEl.textContent = !s.hasSwarm ? '' : shown === total ? plural(total, 'message') : `${shown} of ${plural(total, 'message')}`;
    const member = s.filters?.member || '';
    pills.hidden = !member;
    if (member) {
      memberPillLabel.textContent = `@${member}`;
      memberPill.title = `Posts from or mentioning ${member}`;
      memberPillClear.setAttribute('aria-label', `Clear filter for ${member}`);
    }
    const search = String(s.filters?.search || '');
    if (document.activeElement !== searchInput && searchInput.value !== search) searchInput.value = search;
    searchInput.disabled = !s.hasSwarm;
  }

  /* ---------- Messages ---------- */
  function buildSystem(msg) {
    const text = oneLine(String(msg.text ?? '').replace(/^\[SYSTEM\]\s*/i, '')) || 'System event';
    const node = el('div', 'ps-msg-system', null, { 'data-seq': msg.seq, role: 'note', title: text.length > 200 ? text : null });
    const timeEl = el('time', 'ps-msg-time', relTime(msg.time), { datetime: msg.time || null, title: absTime(msg.time) || null });
    node.append(el('span', 'ps-msg-system-text', truncateEnd(text, 200)), timeEl);
    return { node, timeEl };
  }

  function toggleExpanded(seq, body, button) {
    const open = !expanded.has(seq);
    if (open) expanded.add(seq);
    else expanded.delete(seq);
    body.classList.toggle('is-clamped', !open);
    button.textContent = open ? 'Show less' : 'Show more';
    button.setAttribute('aria-expanded', String(open));
    const entry = rendered.get(seq);
    if (!entry) return;
    entry.sig = messageSig(entry.grouped, seq);
    // When folding a tall post, keep its start in view instead of losing the reader.
    if (!open && entry.node.getBoundingClientRect().top < stream.getBoundingClientRect().top) {
      entry.node.scrollIntoView({ block: 'start' });
    }
  }

  function renderBody(body, text) {
    try {
      body.append(renderSafeMessageBody(text, { knownMembers, searchQuery: currentQuery, onMentionClick, onFileClick, onCopyCode }));
    } catch (err) {
      console.error('[pi-swarm] Cannot render message body.', err);
      body.append(el('p', 'ps-md-p', String(text ?? '')));
    }
  }

  function buildMessage(msg, grouped) {
    const seq = Number(msg.seq);
    const agent = String(msg.agent || 'unknown');
    const node = el('article', 'ps-msg', null, { 'data-seq': seq, 'data-agent': agent, 'aria-label': `${agent}, message ${seq}` });
    if (agent === 'coordinator') node.classList.add('ps-msg--coordinator');
    if (grouped) node.classList.add('ps-msg--grouped');

    const timeEl = el('time', 'ps-msg-time', relTime(msg.time), { datetime: msg.time || null, title: absTime(msg.time) || null });
    if (!grouped) {
      const head = el('header', 'ps-msg-head');
      const member = memberLookup.get(agent.toLowerCase());
      let agentEl;
      if (member) {
        agentEl = el('button', 'ps-msg-agent', agent, { type: 'button', title: `Show ${agent} details` });
        agentEl.addEventListener('click', () => call('openWorkerDrawer', member));
      } else {
        agentEl = el('span', 'ps-msg-agent', agent);
      }
      head.append(agentEl, timeEl, el('span', 'ps-msg-seq', `#${seq}`));
      node.append(head);
    }

    const body = el('div', 'ps-msg-body', null, { id: `${uid}-body-${seq}` });
    renderBody(body, msg.text);
    node.append(body);

    // Do not fold while searching, so highlights stay visible.
    if (isLong(msg.text) && !currentQuery) {
      const open = expanded.has(seq);
      if (!open) body.classList.add('is-clamped');
      const toggle = el('button', 'ps-msg-expand', open ? 'Show less' : 'Show more', {
        type: 'button',
        'aria-expanded': String(open),
        'aria-controls': body.id,
      });
      toggle.addEventListener('click', () => toggleExpanded(seq, body, toggle));
      node.append(toggle);
    }

    const actionsEl = el('div', 'ps-msg-actions', null, { role: 'group', 'aria-label': `Actions for message ${seq}` });
    if (grouped) actionsEl.append(timeEl);
    const replyBtn = el('button', 'ps-btn ps-btn--ghost ps-btn--sm ps-msg-action', '@Reply', { type: 'button', title: `Mention ${agent} in the composer` });
    replyBtn.addEventListener('click', () => call('mentionWorker', agent));
    const copyBtn = el('button', 'ps-btn ps-btn--ghost ps-btn--sm ps-msg-action', 'Copy', { type: 'button', title: 'Copy message text' });
    copyBtn.addEventListener('click', () => call('copyText', String(msg.text ?? ''), 'Message'));
    actionsEl.append(replyBtn, copyBtn);
    node.append(actionsEl);

    return { node, timeEl };
  }

  function messageSig(grouped, seq) {
    return `m|${grouped ? 1 : 0}|${expanded.has(seq) ? 1 : 0}|${currentQuery}|${membersKey}`;
  }

  function renderStream(messages, reset) {
    const sorted = [...messages].sort((a, b) => Number(a.seq) - Number(b.seq));
    const desired = [];
    let prev = null;
    for (const msg of sorted) {
      const seq = Number(msg?.seq);
      if (!Number.isFinite(seq)) continue;
      const system = isSystem(msg);
      let grouped = false;
      if (!system && prev && !prev.system && prev.agent === msg.agent) {
        const gap = timeMs(msg.time) - timeMs(prev.time);
        grouped = gap >= 0 && gap <= GROUP_WINDOW_MS;
      }
      prev = { agent: msg.agent, time: msg.time, system };
      const sig = system ? `s|${msg.text}` : messageSig(grouped, seq);
      let entry = rendered.get(seq);
      if (!entry || entry.sig !== sig) {
        entry = { ...(system ? buildSystem(msg) : buildMessage(msg, grouped)), sig, msg, grouped };
        rendered.set(seq, entry);
      } else if (entry.timeEl) {
        entry.timeEl.textContent = relTime(msg.time);
      }
      desired.push(entry);
    }

    const keep = new Set(desired.map((e) => e.node));
    for (const [seq, entry] of rendered) if (!keep.has(entry.node)) rendered.delete(seq);
    for (const child of [...list.children]) if (!keep.has(child)) child.remove();
    let ref = list.firstChild;
    for (const entry of desired) {
      if (entry.node === ref) ref = ref.nextSibling;
      else list.insertBefore(entry.node, ref);
    }

    const tailSeq = desired.length ? Number(desired[desired.length - 1].msg.seq) : 0;
    if (reset) {
      pinned = true;
      unseen = 0;
      stickToBottom();
    } else {
      const fresh = desired.filter((e) => Number(e.msg.seq) > lastTailSeq);
      if (fresh.length) {
        if (pinned) stickToBottom();
        else unseen += fresh.length;
        announceNew(fresh);
      }
    }
    lastTailSeq = reset ? tailSeq : Math.max(lastTailSeq, tailSeq);
    renderJump();
  }

  function announceNew(fresh) {
    if (firstPaint || stream.clientHeight === 0) return;
    const posts = fresh.filter((e) => !isSystem(e.msg));
    if (!posts.length) return;
    announce(posts.length === 1 ? `New message from ${posts[0].msg.agent}.` : `${posts.length} new messages.`);
  }

  /* ---------- Empty states ---------- */
  function renderEmpty(s, shown, total) {
    let conf = null;
    if (!s.hasSwarm && s.loading) conf = { key: 'loading', title: 'Loading swarm...' };
    else if (!s.hasSwarm && s.error) conf = { key: `error|${s.error}`, title: 'Cannot load the swarm', text: String(s.error), label: 'Retry', onClick: () => call('refresh', { full: true }) };
    else if (!s.hasSwarm) conf = { key: 'none', title: 'No swarm yet', text: 'Start a swarm to coordinate workers and follow their conversation here.', label: 'Start swarm', primary: true, onClick: () => call('openSpawnDialog', 'swarm') };
    else if (total === 0) conf = { key: 'quiet', title: 'The board is quiet', text: 'Add a worker to get the conversation started.', label: 'Add worker', primary: true, onClick: () => call('openSpawnDialog', 'worker') };
    else if (shown === 0) conf = { key: 'nomatch', title: 'No matching messages', text: 'Nothing on the board matches this filter.', label: 'Clear filter', onClick: clearAllFilters };

    const key = conf ? conf.key : '';
    if (key === emptyKey) return;
    emptyKey = key;
    if (!conf) {
      emptyEl.hidden = true;
      emptyEl.replaceChildren();
      return;
    }
    const nodes = [el('p', 'ps-empty-title', conf.title, conf.key === 'loading' ? { role: 'status' } : null)];
    if (conf.text) nodes.push(el('p', 'ps-empty-text', conf.text));
    if (conf.label) {
      const button = el('button', `ps-btn ps-btn--sm ${conf.primary ? 'ps-btn--primary' : 'ps-btn--ghost'}`, conf.label, { type: 'button' });
      button.addEventListener('click', conf.onClick);
      nodes.push(button);
    }
    emptyEl.replaceChildren(...nodes);
    emptyEl.hidden = false;
  }

  /* ---------- Update ---------- */
  function update(next) {
    if (destroyed || !next) return;
    state = next;
    let reset = firstPaint;

    const swarmId = next.activeSwarmId ?? next.swarm?.swarm_id ?? null;
    if (swarmId !== lastSwarmId) {
      expanded.clear();
      rendered.clear();
      list.replaceChildren();
      lastTailSeq = 0;
      lastSwarmId = swarmId;
      reset = true;
    }

    const filterKey = `${next.filters?.member || ''}\n${next.filters?.search || ''}`;
    if (filterKey !== lastFilterKey) {
      if (lastFilterKey !== null) reset = true;
      lastFilterKey = filterKey;
    }
    currentQuery = String(next.filters?.search || '').trim();

    refreshMembers(next);
    renderRoster(next);
    const total = Array.isArray(next.messages) ? next.messages.length : 0;
    const shown = next.hasSwarm ? selectMessages(store, next) : [];
    renderToolbar(next, shown.length, total);
    renderStream(shown, reset);
    renderEmpty(next, shown.length, total);
    firstPaint = false;
  }

  const timeTimer = setInterval(() => {
    if (destroyed || (typeof document !== 'undefined' && document.hidden)) return;
    for (const entry of rendered.values()) if (entry.timeEl) entry.timeEl.textContent = relTime(entry.msg.time);
  }, TIME_REFRESH_MS);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(searchTimer);
    clearInterval(timeTimer);
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    resizeObserver?.disconnect();
    searchInput.removeEventListener('input', onSearchInput);
    searchInput.removeEventListener('keydown', onSearchKey);
    memberPillClear.removeEventListener('click', onClearMember);
    jumpBtn.removeEventListener('click', onJump);
    stream.removeEventListener('scroll', onScroll);
    rendered.clear();
    expanded.clear();
    container.replaceChildren();
    container.classList.remove('ps-board-feed');
    state = null;
  }

  if (typeof store?.getState === 'function') update(store.getState());

  return { update, destroy };
}
