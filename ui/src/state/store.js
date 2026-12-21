// Pi Swarm Side Panel - state store.
//
// Contract: ui/CONTRACT.md section 4.2.
// A small synchronous store held in memory only (no storage APIs). Every
// change replaces the state object, so views can compare references.
// Snapshot merges are deduped by message `seq`. A swarm switch resets
// swarm-scoped state (selection, member filter, search).

export const TABS = Object.freeze(['workers', 'live']);

const COORDINATOR = 'coordinator';
const MAX_MESSAGES = 1000;
const STATUSES = new Set(['working', 'waiting', 'stopped', 'killed']);
const NODE_STATUSES = new Set(['online', 'offline', 'disabled', 'unknown']);
const WORKSPACES = new Set(['inherit', 'share', 'branch']);
const COUNT_KEYS = ['active', 'working', 'waiting', 'stopped', 'killed'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value, fallback = null) {
  return typeof value === 'string' ? value : fallback;
}

function num(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCounts(raw) {
  const counts = {};
  for (const key of COUNT_KEYS) counts[key] = Math.max(0, num(raw?.[key], 0));
  return counts;
}

function createInitialState() {
  return {
    connected: false,
    loading: true,
    error: null,
    theme: 'light',
    capabilities: { serverTools: true, message: false, updateModelContext: false, openLinks: false },
    activeTab: 'workers',
    pollEnabled: true,
    pollStatus: 'idle',
    lastSyncedAt: null,
    swarms: [],
    activeSwarmId: null,
    hasSwarm: false,
    swarm: null,
    nodes: [],
    members: [],
    counts: normalizeCounts(null),
    messages: [],
    headSeq: 0,
    lastSeenBoardSeq: 0,
    filters: { search: '', member: '', showKilled: false },
    selectedWorker: null,
    modelsCache: null,
  };
}

function normalizeMetrics(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    turns_completed: num(raw.turns_completed, 0),
    turns_failed: num(raw.turns_failed, 0),
    turns_timed_out: num(raw.turns_timed_out, 0),
    queued_wakes: num(raw.queued_wakes, 0),
    peak_concurrent_turns: num(raw.peak_concurrent_turns, 0),
  };
}

function normalizeSwarm(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    swarm_id: str(raw.swarm_id),
    title: str(raw.title, ''),
    repo_root: str(raw.repo_root),
    default_model: str(raw.default_model),
    head_seq: num(raw.head_seq, 0),
    metrics: normalizeMetrics(raw.metrics),
  };
}

function normalizeMember(raw) {
  if (!isPlainObject(raw) || typeof raw.name !== 'string' || !raw.name) return null;
  return {
    name: raw.name,
    node: str(raw.node, 'local'),
    model: str(raw.model),
    status: STATUSES.has(raw.status) ? raw.status : 'stopped',
    parent: str(raw.parent),
    workspace: WORKSPACES.has(raw.workspace) ? raw.workspace : 'inherit',
    cwd: str(raw.cwd),
    branch: str(raw.branch),
    activity: str(raw.activity),
    idle_seconds: num(raw.idle_seconds),
    post_count: num(raw.post_count, 0),
    last_post_at: str(raw.last_post_at),
    last_message: str(raw.last_message),
  };
}

function normalizeNode(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  return {
    id: raw.id,
    transport: raw.transport === 'ssh' ? 'ssh' : 'local',
    host: str(raw.host),
    active_endpoint: str(raw.active_endpoint),
    status: NODE_STATUSES.has(raw.status) ? raw.status : 'unknown',
    enabled: raw.enabled !== false,
    active_workers: Math.max(0, num(raw.active_workers, 0)),
    max_workers: Math.max(0, num(raw.max_workers, 0)),
    mem_total_mb: num(raw.mem_total_mb),
    mem_available_mb: num(raw.mem_available_mb),
    load_1m: num(raw.load_1m),
    latency_ms: num(raw.latency_ms),
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : [],
  };
}

function normalizeMessage(raw) {
  if (!isPlainObject(raw)) return null;
  const seq = num(raw.seq);
  if (seq === null || seq < 0) return null;
  return {
    seq,
    agent: str(raw.agent, ''),
    text: typeof raw.text === 'string' ? raw.text : String(raw.text ?? ''),
    time: str(raw.time),
    mentions: Array.isArray(raw.mentions) ? raw.mentions.filter((m) => typeof m === 'string') : [],
    all: raw.all === true,
  };
}

/** Merge messages by `seq` (incoming wins), sorted ascending and capped. */
function mergeMessages(base, incoming) {
  const bySeq = new Map();
  for (const msg of base) bySeq.set(msg.seq, msg);
  for (const raw of incoming) {
    const msg = normalizeMessage(raw);
    if (msg) bySeq.set(msg.seq, msg);
  }
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return merged.length > MAX_MESSAGES ? merged.slice(-MAX_MESSAGES) : merged;
}

export function createStore() {
  let state = createInitialState();
  let hydrated = false;
  const listeners = new Set();
  const memo = { messages: null, filters: null, filtered: [], members: null, active: [], killed: [] };

  function commit(next) {
    const prev = state;
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state, prev);
      } catch (err) {
        console.error('[pi-swarm store] Listener failed.', err);
      }
    }
  }

  function getState() {
    return state;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function setState(partial) {
    if (!isPlainObject(partial)) return;
    const changed = Object.keys(partial).some((key) => !Object.is(state[key], partial[key]));
    if (changed) commit({ ...state, ...partial });
  }

  function setFilters(partial) {
    if (!isPlainObject(partial)) return;
    const prev = state.filters;
    const next = { ...prev };
    if ('search' in partial) next.search = typeof partial.search === 'string' ? partial.search : '';
    if ('member' in partial) next.member = typeof partial.member === 'string' ? partial.member.trim() : '';
    if ('showKilled' in partial) next.showKilled = Boolean(partial.showKilled);
    if (next.search !== prev.search || next.member !== prev.member || next.showKilled !== prev.showKilled) {
      commit({ ...state, filters: next });
    }
  }

  function setActiveTab(tab) {
    if (!TABS.includes(tab)) return;
    const patch = { activeTab: tab };
    if (tab === 'live') patch.lastSeenBoardSeq = state.headSeq;
    setState(patch);
  }

  /** Mark all board messages as seen (the board is visible in split view). */
  function markBoardSeen() {
    if (state.lastSeenBoardSeq !== state.headSeq) setState({ lastSeenBoardSeq: state.headSeq });
  }

  function applySnapshot(snapshot) {
    if (!isPlainObject(snapshot)) return false;
    const prev = state;
    const swarm = snapshot.has_swarm === false ? null : normalizeSwarm(snapshot.swarm);
    const hasSwarm = Boolean(swarm);
    const activeSwarmId = hasSwarm ? str(snapshot.active_swarm_id) || swarm.swarm_id || null : null;
    const switched = hydrated && activeSwarmId !== prev.activeSwarmId;
    const incoming = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const isDelta = hydrated && !switched && snapshot.delta === true && snapshot.reset !== true;

    let messages = [];
    if (hasSwarm) {
      messages = isDelta && !incoming.length ? prev.messages : mergeMessages(isDelta ? prev.messages : [], incoming);
    }
    const lastSeq = messages.length ? messages[messages.length - 1].seq : 0;
    const headSeq = hasSwarm ? (num(snapshot.head_seq, null) ?? (swarm.head_seq || lastSeq)) : 0;
    const seenAll = !hydrated || switched || prev.activeTab === 'live';
    const lastSeenBoardSeq = Math.min(seenAll ? headSeq : prev.lastSeenBoardSeq, headSeq);

    const next = {
      ...prev,
      loading: false,
      error: str(snapshot.error) || null,
      swarms: Array.isArray(snapshot.swarms) ? snapshot.swarms.filter(isPlainObject) : [],
      activeSwarmId,
      hasSwarm,
      swarm,
      nodes: Array.isArray(snapshot.nodes) ? snapshot.nodes.map(normalizeNode).filter(Boolean) : [],
      members: hasSwarm && Array.isArray(snapshot.members) ? snapshot.members.map(normalizeMember).filter(Boolean) : [],
      counts: normalizeCounts(hasSwarm ? snapshot.counts : null),
      messages,
      headSeq,
      lastSeenBoardSeq,
    };
    if (switched) {
      next.selectedWorker = null;
      next.filters = { ...prev.filters, search: '', member: '' };
    }
    hydrated = true;
    commit(next);
    return true;
  }

  function selectFilteredMessages() {
    const { messages, filters } = state;
    if (memo.messages === messages && memo.filters === filters) return memo.filtered;
    const member = filters.member;
    const query = filters.search.trim().toLowerCase();
    let result = messages;
    if (member || query) {
      result = messages.filter((msg) => {
        if (member && msg.agent !== member && !msg.all && !msg.mentions.includes(member)) return false;
        return !query || msg.text.toLowerCase().includes(query) || msg.agent.toLowerCase().includes(query);
      });
    }
    memo.messages = messages;
    memo.filters = filters;
    memo.filtered = result;
    return result;
  }

  function splitMembers() {
    if (memo.members !== state.members) {
      const workers = state.members.filter((m) => m.name !== COORDINATOR);
      memo.active = workers.filter((m) => m.status !== 'killed');
      memo.killed = workers.filter((m) => m.status === 'killed');
      memo.members = state.members;
    }
    return memo;
  }

  function selectActiveMembers() {
    return splitMembers().active;
  }

  function selectKilledMembers() {
    return splitMembers().killed;
  }

  function selectUnreadBoardCount() {
    const { messages, lastSeenBoardSeq } = state;
    let count = 0;
    for (let i = messages.length - 1; i >= 0 && messages[i].seq > lastSeenBoardSeq; i -= 1) count += 1;
    return count;
  }

  return {
    getState,
    subscribe,
    setState,
    setFilters,
    setActiveTab,
    markBoardSeen,
    applySnapshot,
    selectFilteredMessages,
    selectActiveMembers,
    selectKilledMembers,
    selectUnreadBoardCount,
  };
}

export default createStore;
