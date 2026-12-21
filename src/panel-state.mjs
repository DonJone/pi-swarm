/**
 * Pi Swarm panel snapshot builder (ui/CONTRACT.md section 1.1).
 * Turns SwarmHub / SwarmStore state into a compact, sanitized JSON snapshot
 * for the sandboxed panel iframe. Node.js built-ins only.
 */
import { Buffer } from 'node:buffer';
import { COORDINATOR } from './mentions.mjs';

export const SNAPSHOT_MAX_BYTES = 512 * 1024;
export const SNAPSHOT_BUDGET_BYTES = 448 * 1024;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const MAX_MEMBERS = 256;
const MAX_MENTIONS = 64;
const MAX_TEXT_CHARS = 16000;
const MIN_TEXT_CHARS = 2000;
const MAX_FIELD_CHARS = 256;
const MAX_NAME_CHARS = 64;
const MAX_PATH_CHARS = 1024;
const PREVIEW_CHARS = 140;
const ELLIPSIS = '\u2026';
const SWARM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MEMBER_STATUSES = new Set(['working', 'waiting', 'stopped', 'killed']);
const NODE_STATUSES = new Set(['online', 'offline', 'disabled', 'unknown']);
const WORKSPACES = new Set(['inherit', 'share', 'branch']);
// C0/C1 controls (except tab, LF, CR), bidi embeddings/overrides/isolates, and BOM.
const UNSAFE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function toWellFormed(s) {
  return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s.replace(LONE_SURROGATE_RE, '\uFFFD');
}

/** Cut to max chars (ellipsis included) without splitting a surrogate pair. */
function truncate(s, max) {
  if (s.length <= max) return s;
  let cut = Math.max(0, max - 1);
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return s.slice(0, cut) + ELLIPSIS;
}

/** Sanitize any scalar into a safe, well-formed, length-capped string. */
export function sanitizeText(value, max = MAX_FIELD_CHARS) {
  const type = typeof value;
  if (type !== 'string' && type !== 'number' && type !== 'boolean') return '';
  let s = String(value);
  if (s.length > max * 4) s = s.slice(0, max * 4);
  s = toWellFormed(s).replace(UNSAFE_CHARS_RE, '');
  return truncate(s, max);
}

function optText(value, max = MAX_FIELD_CHARS) {
  const s = sanitizeText(value, max).trim();
  return s || null;
}

function previewText(value) {
  const s = sanitizeText(value, PREVIEW_CHARS * 8)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s ? truncate(s, PREVIEW_CHARS) : null;
}

function safeInt(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clampInt(value, min, max, fallback) {
  return Math.min(max, Math.max(min, safeInt(value, fallback)));
}

function isoTime(value) {
  return optText(value, 40);
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function emptyCounts() {
  return { active: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeMetrics(raw) {
  if (!isPlainObject(raw)) return null;
  const nonNegInt = (v) => (Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);
  return {
    turns_completed: nonNegInt(raw.turns_completed),
    turns_failed: nonNegInt(raw.turns_failed),
    turns_timed_out: nonNegInt(raw.turns_timed_out),
    queued_wakes: nonNegInt(raw.queued_wakes),
    peak_concurrent_turns: nonNegInt(raw.peak_concurrent_turns),
  };
}

function summarizeRuntime(swarmId, runtime, activeId) {
  const store = runtime?.store;
  const members = store?.state?.members || {};
  const workers = runtime?.workers;
  let activeWorkers = 0;
  let workingWorkers = 0;
  for (const [name, m] of Object.entries(members)) {
    if (name === COORDINATOR || m?.status === 'killed') continue;
    activeWorkers += 1;
    const live = workers?.get?.(name);
    const status = live && live.alive ? (live.isWorking ? 'working' : 'waiting') : 'stopped';
    if (status === 'working') workingWorkers += 1;
  }
  return {
    swarm_id: swarmId,
    title: optText(store?.state?.title) || swarmId,
    repo_root: optText(store?.state?.repo_root, MAX_PATH_CHARS),
    updated_at: isoTime(store?.state?.updated_at || store?.state?.created_at),
    member_count: Object.keys(members).length,
    active_workers: activeWorkers,
    working_workers: workingWorkers,
    active: swarmId === activeId,
  };
}

function listInMemorySwarms(hub, activeId) {
  if (!hub?.swarms || typeof hub.swarms.entries !== 'function') return [];
  const list = [];
  for (const [id, runtime] of hub.swarms.entries()) {
    if (!SWARM_ID_RE.test(id)) continue;
    list.push(summarizeRuntime(id, runtime, activeId));
  }
  list.sort((a, b) => {
    const aLive = a.active_workers > 0 ? 1 : 0;
    const bLive = b.active_workers > 0 ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
  return list;
}

function sanitizeNodes(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw.slice(0, 64)) {
    if (!isPlainObject(item)) continue;
    const id = optText(item.id, MAX_NAME_CHARS);
    if (!id) continue;
    const status = NODE_STATUSES.has(item.status) ? item.status : 'unknown';
    out.push({
      id,
      transport: item.transport === 'ssh' ? 'ssh' : 'local',
      host: optText(item.host, 128),
      active_endpoint: optText(item.active_endpoint, 128),
      status,
      enabled: item.enabled !== false,
      active_workers: Math.max(0, safeInt(item.active_workers, 0)),
      max_workers: Math.max(0, safeInt(item.max_workers, 0)),
      mem_total_mb: safeInt(item.mem_total_mb, null),
      mem_available_mb: safeInt(item.mem_available_mb, null),
      load_1m: Number.isFinite(Number(item.load_1m)) ? Number(Number(item.load_1m).toFixed(2)) : null,
      latency_ms: safeInt(item.latency_ms, null),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 16).map((t) => optText(t, 32)).filter(Boolean) : [],
    });
  }
  return out;
}

function resolveHubNodes(hub, statusNodes = null) {
  if (!hub?.nodes?.isMultiNode?.()) return null;
  if (Array.isArray(statusNodes)) return sanitizeNodes(statusNodes);
  if (typeof hub.nodes.getNodesSummary === 'function') {
    const activeCounts = new Map();
    if (hub?.swarms && typeof hub.swarms.values === 'function') {
      for (const rt of hub.swarms.values()) {
        for (const [name, m] of Object.entries(rt?.store?.state?.members || {})) {
          if (name === COORDINATOR || m?.status === 'killed') continue;
          const nid = m.node || 'local';
          activeCounts.set(nid, (activeCounts.get(nid) || 0) + 1);
        }
      }
    }
    return sanitizeNodes(hub.nodes.getNodesSummary({ activeCounts }));
  }
  return null;
}

function emptySnapshot(swarms, error = null, nodes = null) {
  const snap = {
    has_swarm: false,
    active_swarm_id: null,
    swarms,
    swarm: null,
    members: [],
    counts: emptyCounts(),
    messages: [],
    messages_truncated: false,
    delta: false,
    head_seq: 0,
    ...(Array.isArray(nodes) ? { nodes } : {}),
    generated_at: new Date().toISOString(),
  };
  if (error) snap.error = sanitizeText(error, 512);
  return snap;
}

/** One pass over the board: post_count, last_post_at, last text per agent. */
function memberStats(messages) {
  const stats = new Map();
  for (const m of messages) {
    if (!m || typeof m.agent !== 'string') continue;
    const s = stats.get(m.agent) || { count: 0, at: null, text: null };
    s.count += 1;
    s.at = m.time ?? null;
    s.text = m.text ?? null;
    stats.set(m.agent, s);
  }
  return stats;
}

function normalizeMember(raw, stats) {
  const name = optText(raw?.name, MAX_NAME_CHARS);
  if (!name) return null;
  const s = stats.get(raw.name);
  return {
    name,
    node: optText(raw.node, MAX_NAME_CHARS) || 'local',
    model: optText(raw.model),
    status: MEMBER_STATUSES.has(raw.status) ? raw.status : 'stopped',
    parent: optText(raw.parent, MAX_NAME_CHARS),
    workspace: WORKSPACES.has(raw.workspace) ? raw.workspace : 'inherit',
    cwd: optText(raw.cwd, MAX_PATH_CHARS),
    branch: optText(raw.branch),
    activity: optText(raw.activity, 200),
    idle_seconds: Number.isFinite(raw.idle_seconds) ? Math.max(0, Math.trunc(raw.idle_seconds)) : null,
    post_count: s ? s.count : 0,
    last_post_at: s ? isoTime(s.at) : null,
    last_message: s ? previewText(s.text) : null,
  };
}

function normalizeMessage(m, maxText = MAX_TEXT_CHARS) {
  const seq = safeInt(m?.seq);
  if (seq === null || seq < 1) return null;
  const mentions = Array.isArray(m.mentions)
    ? m.mentions.slice(0, MAX_MENTIONS).map((x) => optText(x, MAX_NAME_CHARS)).filter(Boolean)
    : [];
  return {
    seq,
    agent: optText(m.agent, MAX_NAME_CHARS) || 'unknown',
    text: sanitizeText(m.text, maxText),
    time: isoTime(m.time),
    mentions,
    all: m.all === true,
  };
}

/** Newest `limit` posts with seq > from, oldest first. Walks back from the tail. */
function selectMessages(all, from, limit) {
  const picked = [];
  let truncated = false;
  for (let i = all.length - 1; i >= 0; i--) {
    const seq = Number(all[i]?.seq);
    if (!(seq > from)) {
      if (seq <= from) break;
      continue;
    }
    if (picked.length >= limit) {
      truncated = true;
      break;
    }
    picked.push(all[i]);
  }
  return { picked: picked.reverse(), truncated };
}

/** Keep the snapshot without messages under budget: drop heavy member fields, then rows. */
function shrinkBase(snap) {
  if (byteSize(snap) < SNAPSHOT_BUDGET_BYTES) return;
  for (const m of snap.members) {
    m.cwd = null;
    m.activity = null;
    m.last_message = null;
  }
  while (snap.swarms.length > 1 && byteSize(snap) >= SNAPSHOT_BUDGET_BYTES) {
    const idx = snap.swarms.findLastIndex((s) => !s.active);
    if (idx === -1) break;
    snap.swarms.splice(idx, 1);
  }
  while (snap.members.length > 0 && byteSize(snap) >= SNAPSHOT_BUDGET_BYTES) snap.members.pop();
  snap.error = 'Snapshot trimmed to fit the size budget.';
}

/** Add posts newest first until the budget is reached; trim long text before dropping. */
function fitMessages(snap, raw) {
  let used = byteSize(snap);
  const kept = [];
  let truncated = false;
  for (let i = raw.length - 1; i >= 0; i--) {
    let msg = normalizeMessage(raw[i]);
    if (!msg) continue;
    let size = byteSize(msg) + 1;
    if (used + size >= SNAPSHOT_BUDGET_BYTES) {
      truncated = true;
      msg = normalizeMessage(raw[i], MIN_TEXT_CHARS);
      size = byteSize(msg) + 1;
      if (used + size >= SNAPSHOT_BUDGET_BYTES) break;
    }
    used += size;
    kept.push(msg);
  }
  return { messages: kept.reverse(), truncated };
}

/**
 * Build the panel snapshot. Full load when sinceSeq is 0, delta when 0 < sinceSeq <= head_seq,
 * and a full reload with reset: true when sinceSeq > head_seq.
 */
export function buildPanelSnapshot(hub, { swarmId = null, sessionId = null, sinceSeq = 0, limit = DEFAULT_LIMIT } = {}) {
  const requested = optText(swarmId, 128);
  const sessionTarget =
    !requested && sessionId && typeof hub?.resolveSessionSwarmId === 'function'
      ? optText(hub.resolveSessionSwarmId(sessionId), 128)
      : null;
  const inMemory = listInMemorySwarms(hub, null);
  const activeFallback = optText(hub?.activeSwarmId, 128);
  const validFallback = activeFallback && hub?.swarms?.has?.(activeFallback) ? activeFallback : inMemory[0]?.swarm_id || null;
  const targetId = requested || sessionTarget || validFallback;

  const clusterNodes = resolveHubNodes(hub);
  if (!targetId) return emptySnapshot([], null, clusterNodes);
  if (!SWARM_ID_RE.test(targetId) || !hub?.swarms?.has?.(targetId)) {
    return emptySnapshot(inMemory, `Swarm "${targetId}" not found.`, clusterNodes);
  }

  let status;
  let store;
  try {
    status = hub.getStatus({ swarmId: targetId });
    store = hub.swarms?.get(status?.swarm_id)?.store;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const safeError = message.includes('does not exist')
      ? `Swarm "${targetId}" not found.`
      : 'Unable to load swarm status.';
    return emptySnapshot(inMemory, safeError, clusterNodes);
  }
  if (!status?.swarm_id || !store) return emptySnapshot(inMemory, `Swarm "${targetId}" is not available.`, clusterNodes);

  const activeId = status.swarm_id;
  const swarms = listInMemorySwarms(hub, activeId);

  const all = Array.isArray(store.messages) ? store.messages : [];
  const headSeq = Math.max(0, safeInt(status.head_seq, 0));
  const cursor = Math.max(0, safeInt(sinceSeq, 0));
  const reset = cursor > headSeq;
  const delta = cursor > 0 && !reset;

  const stats = memberStats(all);
  const members = [];
  const counts = emptyCounts();
  for (const raw of Array.isArray(status.members) ? status.members : []) {
    if (members.length >= MAX_MEMBERS) break;
    const member = normalizeMember(raw, stats);
    if (!member) continue;
    members.push(member);
    if (member.name !== COORDINATOR) counts[member.status] += 1;
  }
  counts.active = counts.working + counts.waiting + counts.stopped;

  const resolvedNodes = resolveHubNodes(hub, status.nodes);
  const snap = {
    has_swarm: true,
    active_swarm_id: activeId,
    swarms,
    swarm: {
      swarm_id: activeId,
      title: optText(status.title) || activeId,
      repo_root: optText(status.repo_root, MAX_PATH_CHARS),
      default_model: optText(status.default_model) ?? '',
      head_seq: headSeq,
      ...(isPlainObject(status.metrics) ? { metrics: sanitizeMetrics(status.metrics) } : {}),
    },
    ...(Array.isArray(resolvedNodes) ? { nodes: resolvedNodes } : {}),
    members,
    counts,
    messages: [],
    messages_truncated: false,
    delta,
    ...(reset ? { reset: true } : {}),
    head_seq: headSeq,
    generated_at: new Date().toISOString(),
  };

  shrinkBase(snap);
  const { picked, truncated } = selectMessages(all, delta ? cursor : 0, clampInt(limit, 1, MAX_LIMIT, DEFAULT_LIMIT));
  const fitted = fitMessages(snap, picked);
  snap.messages = fitted.messages;
  snap.messages_truncated = truncated || fitted.truncated;
  // Final guard: never exceed the budget, whatever the estimate said.
  while (snap.messages.length > 0 && byteSize(snap) >= SNAPSHOT_BUDGET_BYTES) {
    snap.messages.shift();
    snap.messages_truncated = true;
  }
  return snap;
}
