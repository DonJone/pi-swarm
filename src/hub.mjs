/**
 * SwarmHub: Peer-to-peer multi-agent coordinator aligned with Antigravity native swarm.
 * Four member states: waiting, working, stopped, killed.
 * Actions: status, models, add, model, kill, title (+ board post, read, wait).
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import {
  DEFAULT_HELPER_THINKING,
  DEFAULT_MODEL,
  DEFAULT_WORKER_THINKING,
  SwarmStore,
  generateSwarmId,
  listStoredSwarms,
} from './board-store.mjs';
import { COORDINATOR, SYSTEM, isBlockedMessage, validateWorkerName } from './mentions.mjs';
import { NodeRegistry } from './nodes.mjs';
import {
  PiWorker,
  normalizeThinkingLevel,
  parseModelSpec,
  resolvePiBinary,
  withThinkingLevel,
} from './pi-worker.mjs';
import { WORKSPACE_MODES } from './workspace.mjs';

export const DEFAULT_WAIT_SECONDS = 90;
// Stay well below Antigravity's 180s MCP tool-call hard timeout.
export const MAX_WAIT_SECONDS = 120;

/**
 * Resolve a thinking tier from an environment variable, falling back to a default.
 * Invalid env values raise a clear error instead of being silently ignored.
 */
function resolveThinkingTier(envVar, fallback) {
  const raw = process.env[envVar];
  if (typeof raw === 'string' && raw.trim()) {
    return normalizeThinkingLevel(raw);
  }
  return fallback;
}

/** Parse a positive-integer env var, falling back when unset/invalid. */
function positiveIntEnv(envVar, fallback) {
  const raw = process.env[envVar];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Parse a non-negative-integer env var, falling back when unset/invalid. */
function nonNegativeIntEnv(envVar, fallback) {
  const raw = process.env[envVar];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function shortSwarmSlug(swarmId) {
  return swarmId.replace(/^sw-/, '').slice(-10);
}

function formatPostsForPrompt(posts) {
  return posts.map((p) => `#${p.seq} [${p.agent}]: ${p.text}`).join('\n');
}

export function normalizeSessionId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 128) : null;
}

export class SwarmHub {
  constructor({
    dataDir,
    defaultModel = null,
    piBinary = resolvePiBinary(),
    extensionPath = undefined,
    requestTimeoutMs = undefined,
    abortGraceMs = undefined,
    nodesConfig = null,
    nodesFile = null,
  } = {}) {
    this.dataDir = dataDir;
    // Hub-wide default model (CLI --default-model or PI_SWARM_DEFAULT_MODEL), used when a
    // swarm or worker does not specify its own model.
    const resolvedDefault =
      defaultModel !== null && defaultModel !== undefined
        ? String(defaultModel).trim()
        : String(process.env.PI_SWARM_DEFAULT_MODEL || '').trim();
    this.defaultModel = resolvedDefault || null;
    this.piBinary = piBinary;
    this.extensionPath = extensionPath;
    // Single-attempt request timeout (default 300s in PiWorker) and abort->kill grace period.
    this.requestTimeoutMs = requestTimeoutMs;
    this.abortGraceMs = abortGraceMs;
    this.socketPath = null;
    this.ipcServer = null;
    // Hard cap on total non-killed workers per swarm; batch size for parallel worker boot;
    // FIFO cap on concurrently-running worker turns (default 16; 0 = unlimited).
    this.maxWorkers = positiveIntEnv('PI_SWARM_MAX_WORKERS', 128);
    this.spawnConcurrency = positiveIntEnv('PI_SWARM_SPAWN_CONCURRENCY', 8);
    this.maxConcurrentTurns = nonNegativeIntEnv('PI_SWARM_MAX_CONCURRENT_TURNS', 16);

    this.nodes = new NodeRegistry({
      dataDir,
      nodesConfig,
      nodesFile,
      piBinary: this.piBinary,
      defaultMaxWorkers: this.maxWorkers,
    });

    /** @type {Map<string, { store: SwarmStore, workers: Map<string, PiWorker>, pendingWake: Map<string, number>, pendingModelSwitch: Map<string, { model: string, reason: string | null }>, waiters: Set<object> }>} */
    this.swarms = new Map();
    /** @type {Map<string, string>} sessionId -> swarmId */
    this.sessionSwarms = new Map();
    /** @type {Map<string, { swarmId: string, memberName: string }>} */
    this.tokens = new Map();
    this.activeSwarmId = null;
  }

  setSocketPath(socketPath) {
    this.socketPath = socketPath;
  }

  setIpcServer(ipcServer) {
    this.ipcServer = ipcServer;
    if (ipcServer?.socketPath) {
      this.socketPath = ipcServer.socketPath;
    }
  }

  #activeCountsByNode() {
    const counts = new Map();
    for (const runtime of this.swarms.values()) {
      for (const [name, m] of Object.entries(runtime.store.state.members)) {
        if (name === COORDINATOR || m.status === 'killed') continue;
        const nodeId = m.node || 'local';
        counts.set(nodeId, (counts.get(nodeId) || 0) + 1);
      }
    }
    return counts;
  }

  authenticateWorker(token) {
    if (!token) return null;
    return this.tokens.get(token) || null;
  }

  listSwarms() {
    return listStoredSwarms(this.dataDir);
  }

  resolveSessionSwarmId(sessionId) {
    const sid = normalizeSessionId(sessionId);
    if (!sid) return null;
    const boundId = this.sessionSwarms.get(sid) || null;
    return boundId && this.swarms.has(boundId) ? boundId : null;
  }

  #createRuntime(store) {
    return {
      store,
      workers: new Map(),
      pendingWake: new Map(),
      /** Members already told about the current prompt's cancellation (one [SYSTEM] notice per prompt). */
      cancelNotified: new Set(),
      pendingModelSwitch: new Map(),
      waiters: new Set(),
      // FIFO turn-dispatch state for PI_SWARM_MAX_CONCURRENT_TURNS and additive status() metrics.
      activeTurns: 0,
      turnQueue: [],
      metrics: {
        turns_completed: 0,
        turns_failed: 0,
        turns_timed_out: 0,
        peak_concurrent_turns: 0,
      },
    };
  }

  #swarmWorkerCounts(runtime) {
    let active = 0;
    let working = 0;
    let waiting = 0;
    let stopped = 0;
    let killed = 0;
    for (const [name, m] of Object.entries(runtime.store.state.members)) {
      if (name === COORDINATOR) continue;
      let status = m.status;
      if (status !== 'killed') {
        const live = runtime.workers.get(name);
        if (live && live.alive) {
          status = live.isWorking ? 'working' : 'waiting';
        } else {
          status = 'stopped';
        }
        active += 1;
      }
      if (status === 'working') working += 1;
      else if (status === 'waiting') waiting += 1;
      else if (status === 'stopped') stopped += 1;
      else if (status === 'killed') killed += 1;
    }
    return { active, working, waiting, stopped, killed };
  }

  #hasActiveWorkers(runtime) {
    return this.#swarmWorkerCounts(runtime).active > 0;
  }

  #getActiveSwarms() {
    const list = [];
    for (const runtime of this.swarms.values()) {
      if (this.#hasActiveWorkers(runtime)) {
        list.push(runtime);
      }
    }
    return list;
  }

  #formatAmbiguousSwarmsError(activeSwarms, { allowFresh = false } = {}) {
    const summary = activeSwarms
      .map((rt) => {
        const c = this.#swarmWorkerCounts(rt);
        const repo = rt.store.state.repo_root ? `, ${rt.store.state.repo_root}` : '';
        return `${rt.store.swarmId} ("${rt.store.state.title}"${repo}, ${c.working} working/${c.active} active)`;
      })
      .join('; ');
    const hint = allowFresh
      ? 'Pass "swarm_id" or "session_id" to target an existing swarm, or pass "fresh": true to start a new swarm.'
      : 'Pass "swarm_id" or "session_id" (or call swarm(action="status", all=true) to list all swarms).';
    return new Error(`Ambiguous swarm target: ${activeSwarms.length} active swarms are running (${summary}). ${hint}`);
  }

  #loadOrGetSwarm(swarmId) {
    let runtime = this.swarms.get(swarmId);
    if (!runtime) {
      const store = new SwarmStore(this.dataDir, swarmId);
      store.load();
      // Non-killed workers without a live process start as stopped so @mentions revive them.
      let changed = false;
      for (const [name, member] of Object.entries(store.state.members)) {
        if (name === COORDINATOR || member.status === 'killed') continue;
        if (member.status !== 'stopped') {
          member.status = 'stopped';
          member.activity = null;
          changed = true;
        }
      }
      if (changed) store.saveMembers();
      runtime = this.#createRuntime(store);
      this.swarms.set(swarmId, runtime);
    }
    return runtime;
  }

  #isSwarmFinished(runtime) {
    const workerEntries = Object.entries(runtime.store.state.members).filter(([name]) => name !== COORDINATOR);
    return workerEntries.length > 0 && workerEntries.every(([, m]) => m.status === 'killed');
  }

  #createSwarm({ title = null, repoRoot = null, defaultModel = null, ownerSession = null } = {}) {
    const absRepo = repoRoot || resolve(process.cwd());
    const id = generateSwarmId();
    const store = new SwarmStore(this.dataDir, id);
    store.create({
      title: title || 'pi-swarm',
      repoRoot: absRepo,
      defaultModel: defaultModel || this.defaultModel || DEFAULT_MODEL,
      ownerSession,
    });
    const runtime = this.#createRuntime(store);
    this.swarms.set(id, runtime);
    this.activeSwarmId = id;
    if (ownerSession) {
      this.sessionSwarms.set(ownerSession, id);
    }
    return runtime;
  }

  listActiveSwarms() {
    const swarms = [];
    let totalActiveWorkers = 0;
    let totalWorkingWorkers = 0;
    for (const runtime of this.swarms.values()) {
      const { store } = runtime;
      const counts = this.#swarmWorkerCounts(runtime);
      totalActiveWorkers += counts.active;
      totalWorkingWorkers += counts.working;
      swarms.push({
        swarm_id: store.swarmId,
        title: store.state.title,
        repo_root: store.state.repo_root,
        owner_session: store.state.owner_session || null,
        head_seq: store.headSeq,
        updated_at: store.state.updated_at || store.state.created_at || '',
        member_count: Object.keys(store.state.members).length,
        active_workers: counts.active,
        working_workers: counts.working,
        finished: this.#isSwarmFinished(runtime),
        counts,
      });
    }
    swarms.sort((a, b) => {
      const aLive = a.active_workers > 0 ? 1 : 0;
      const bLive = b.active_workers > 0 ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      return String(b.updated_at).localeCompare(String(a.updated_at));
    });
    return {
      active_swarm_id: this.activeSwarmId,
      total_active_workers: totalActiveWorkers,
      total_working_workers: totalWorkingWorkers,
      swarms,
    };
  }

  /**
   * Return the targeted swarm, load an explicit swarmId, or auto-create a new swarm.
   * Isolates concurrent main sessions by sessionId, rejects ambiguous omitted targets
   * when multiple active swarms exist, and creates fresh swarms on repo/title/owner change.
   */
  ensureSwarm({
    swarmId = null,
    sessionId = null,
    title = null,
    repoRoot = null,
    defaultModel = null,
    preferFreshOnFinished = false,
    preferFreshOnTitleChange = false,
    fresh = false,
  } = {}) {
    const sid = normalizeSessionId(sessionId);
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    const explicitRepo = typeof repoRoot === 'string' && repoRoot.trim() ? resolve(repoRoot.trim()) : null;

    if (swarmId) {
      const runtime = this.#loadOrGetSwarm(swarmId);
      if (sid && !this.sessionSwarms.has(sid)) {
        this.sessionSwarms.set(sid, swarmId);
      }
      if (!this.activeSwarmId) {
        this.activeSwarmId = swarmId;
      }
      return runtime;
    }

    if (sid) {
      const boundId = this.sessionSwarms.get(sid);
      if (!fresh && boundId && this.swarms.has(boundId)) {
        const bound = this.swarms.get(boundId);
        const boundRepo = bound.store.state.repo_root ? resolve(bound.store.state.repo_root) : null;
        const repoChanged = Boolean(explicitRepo && boundRepo && explicitRepo !== boundRepo);
        const finished = preferFreshOnFinished && this.#isSwarmFinished(bound);
        const titleChanged =
          preferFreshOnTitleChange &&
          Boolean(
            cleanTitle &&
              bound.store.state.title &&
              bound.store.state.title !== 'pi-swarm' &&
              bound.store.state.title !== cleanTitle,
          );
        if (!repoChanged && !finished && !titleChanged) {
          return bound;
        }
      }
      return this.#createSwarm({ title: cleanTitle, repoRoot: explicitRepo, defaultModel, ownerSession: sid });
    }

    if (fresh) {
      return this.#createSwarm({ title: cleanTitle, repoRoot: explicitRepo, defaultModel, ownerSession: null });
    }

    const activeSwarms = this.#getActiveSwarms();
    if (activeSwarms.length > 1) {
      const repoIsNew =
        Boolean(explicitRepo) &&
        activeSwarms.every((rt) => !rt.store.state.repo_root || resolve(rt.store.state.repo_root) !== explicitRepo);
      const titleIsNew =
        preferFreshOnTitleChange &&
        Boolean(cleanTitle) &&
        activeSwarms.every((rt) => rt.store.state.title !== cleanTitle);
      if (repoIsNew || titleIsNew) {
        return this.#createSwarm({ title: cleanTitle, repoRoot: explicitRepo, defaultModel, ownerSession: null });
      }
      throw this.#formatAmbiguousSwarmsError(activeSwarms, { allowFresh: true });
    }

    const candidate =
      activeSwarms.length === 1
        ? activeSwarms[0]
        : this.activeSwarmId && this.swarms.has(this.activeSwarmId)
          ? this.swarms.get(this.activeSwarmId)
          : null;

    if (candidate) {
      const ownerMismatch = Boolean(candidate.store.state.owner_session);
      const candidateRepo = candidate.store.state.repo_root ? resolve(candidate.store.state.repo_root) : null;
      const repoChanged = Boolean(explicitRepo && candidateRepo && explicitRepo !== candidateRepo);
      const finished = preferFreshOnFinished && this.#isSwarmFinished(candidate);
      const titleChanged =
        preferFreshOnTitleChange &&
        Boolean(
          cleanTitle &&
            candidate.store.state.title &&
            candidate.store.state.title !== 'pi-swarm' &&
            candidate.store.state.title !== cleanTitle,
        );
      if (!ownerMismatch && !repoChanged && !finished && !titleChanged) {
        return candidate;
      }
    }

    return this.#createSwarm({ title: cleanTitle, repoRoot: explicitRepo, defaultModel, ownerSession: null });
  }

  #resolveSwarm({ swarmId = null, sessionId = null, allowEmpty = false } = {}) {
    if (swarmId) {
      return this.#loadOrGetSwarm(swarmId);
    }

    const sid = normalizeSessionId(sessionId);
    if (sid) {
      const boundId = this.sessionSwarms.get(sid);
      if (!boundId) {
        if (allowEmpty) return null;
        throw new Error(
          `No active swarm for session "${sid}". Call swarm(action="add") or swarm(action="title") first, or pass "swarm_id".`,
        );
      }
      return this.#loadOrGetSwarm(boundId);
    }

    const activeSwarms = this.#getActiveSwarms();
    if (activeSwarms.length > 1) {
      throw this.#formatAmbiguousSwarmsError(activeSwarms);
    }
    if (activeSwarms.length === 1) {
      return activeSwarms[0];
    }

    if (this.activeSwarmId && this.swarms.has(this.activeSwarmId)) {
      return this.swarms.get(this.activeSwarmId);
    }

    if (allowEmpty) return null;
    throw new Error('No active swarm yet. Call swarm(action="add") or swarm(action="title") first.');
  }

  #requireSwarm(swarmId = null, sessionId = null) {
    return this.#resolveSwarm({ swarmId, sessionId, allowEmpty: false });
  }

  #emitSystem(runtime, message) {
    const entry = runtime.store.appendPost(SYSTEM, message);
    this.#notifyWaiters(runtime);
    return entry;
  }

  /**
   * Unified native-aligned action dispatcher used by both MCP (coordinator) and IPC (workers).
   */
  async handleAction({
    swarmId = null,
    sessionId = null,
    requester = COORDINATOR,
    action,
    name = null,
    brief = null,
    n = null,
    tasks = null,
    model = null,
    thinking = null,
    fork = null,
    workspace = null,
    node = null,
    title = null,
    repoRoot = null,
    fresh = false,
    all = false,
    search = '',
    reason = null,
  }) {
    switch (action) {
      case 'status':
        if (all && requester === COORDINATOR) {
          return this.listActiveSwarms();
        }
        return this.getStatus({ swarmId, sessionId });
      case 'nodes':
        return this.listNodes({ refresh: true });
      case 'models':
        return this.listModels({ all: Boolean(all), search, node });
      case 'title':
        if (requester !== COORDINATOR) {
          throw new Error('Only coordinator can set the swarm title.');
        }
        return this.setTitle({ swarmId, sessionId, title, repoRoot, fresh: Boolean(fresh) });
      case 'add':
        return this.addWorker({
          swarmId,
          sessionId: requester === COORDINATOR ? sessionId : null,
          parent: requester,
          name,
          brief,
          n,
          tasks,
          model,
          thinking,
          fork,
          workspace,
          node,
          title,
          repoRoot,
          fresh: Boolean(fresh),
        });
      case 'model':
        return this.switchModel({
          swarmId,
          sessionId: requester === COORDINATOR ? sessionId : null,
          requester,
          name,
          model,
          thinking,
          reason,
        });
      case 'sync':
        if (requester !== COORDINATOR) {
          throw new Error('Only coordinator can sync remote worker branches.');
        }
        return this.syncWorker({
          swarmId,
          sessionId,
          name,
          all: Boolean(all),
        });
      case 'kill':
        return this.killWorker({
          swarmId,
          sessionId: requester === COORDINATOR ? sessionId : null,
          requester,
          name,
          all: Boolean(all),
        });
      default:
        throw new Error(`Unknown swarm action "${action}". Use: status, nodes, models, add, model, sync, kill, title.`);
    }
  }

  setTitle({ swarmId = null, sessionId = null, title, repoRoot = null, fresh = false }) {
    if (typeof title !== 'string' || !title.trim()) {
      throw new Error('A non-empty "title" is required.');
    }
    const cleanTitle = title.trim();
    const runtime = this.ensureSwarm({
      swarmId,
      sessionId,
      title: cleanTitle,
      repoRoot,
      preferFreshOnFinished: true,
      fresh,
    });
    runtime.store.state.title = cleanTitle;
    runtime.store.saveMembers();
    return {
      swarm_id: runtime.store.swarmId,
      title: runtime.store.state.title,
      repo_root: runtime.store.state.repo_root,
      default_model: runtime.store.state.default_model,
      ...(runtime.store.state.owner_session ? { owner_session: runtime.store.state.owner_session } : {}),
    };
  }

  async listNodes({ refresh = true } = {}) {
    const activeCounts = this.#activeCountsByNode();
    const nodes = await this.nodes.probeAll({ force: refresh, activeCounts });
    return {
      multi_node: this.nodes.isMultiNode(),
      policy: this.nodes.policy,
      sync_dirty: this.nodes.syncDirty,
      ipc_mode: this.nodes.ipcConfig.mode,
      nodes,
    };
  }

  async listModels({ all = false, search = '', node = null } = {}) {
    let driver = null;
    if (typeof node === 'string' && node.trim() && node.trim().toLowerCase() !== 'auto') {
      driver = this.nodes.getDriver(node);
      if (!driver) {
        throw new Error(`Unknown node "${node}". Configured nodes: ${this.nodes.order.join(', ')}.`);
      }
    } else {
      const localDriver = this.nodes.getDriver('local');
      if (localDriver && localDriver.config.enabled !== false && localDriver.config.max_workers > 0) {
        driver = localDriver;
      } else {
        driver = await this.nodes.selectNode({
          activeCounts: this.#activeCountsByNode(),
          probeBeforeSelect: true,
        });
      }
    }

    const raw = await driver.listModels({ all: Boolean(all), search });
    return {
      node: driver.id,
      default_model: this.defaultModel || DEFAULT_MODEL,
      raw,
    };
  }

  #memberDepth(store, memberName) {
    let depth = 0;
    let cursor = memberName;
    const seen = new Set();
    while (cursor && cursor !== COORDINATOR && !seen.has(cursor)) {
      seen.add(cursor);
      const member = store.state.members[cursor];
      if (!member) break;
      depth += 1;
      cursor = member.parent;
    }
    return depth;
  }

  #resolveDefaultWorkerModel(store, parentName) {
    const workerDepth = this.#memberDepth(store, parentName) + 1;
    const thinkingLevel =
      workerDepth >= 2
        ? resolveThinkingTier('PI_SWARM_HELPER_THINKING', DEFAULT_HELPER_THINKING)
        : resolveThinkingTier('PI_SWARM_WORKER_THINKING', DEFAULT_WORKER_THINKING);
    return withThinkingLevel(store.state.default_model || this.defaultModel || DEFAULT_MODEL, thinkingLevel);
  }

  #resolveModelWithThinking({ model = null, thinking = null, baseFallback, defaultFn = null }) {
    const explicitModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const explicitThinking =
      thinking !== null && thinking !== undefined && String(thinking).trim()
        ? normalizeThinkingLevel(thinking)
        : null;

    if (explicitModel && explicitThinking) {
      const parsed = parseModelSpec(explicitModel);
      if (parsed.thinking && parsed.thinking !== explicitThinking) {
        throw new Error(
          `Conflicting thinking levels: model "${explicitModel}" specifies ":${parsed.thinking}" but thinking="${explicitThinking}".`,
        );
      }
      return withThinkingLevel(explicitModel, explicitThinking);
    }
    if (explicitModel) {
      return explicitModel;
    }
    if (explicitThinking) {
      return withThinkingLevel(baseFallback, explicitThinking);
    }
    return defaultFn ? defaultFn() : baseFallback;
  }

  #resolveForkSource(store, fork) {
    if (!fork) return null;
    const forkName = String(fork).trim().toLowerCase();
    if (forkName === COORDINATOR) {
      throw new Error(
        'Cannot fork "coordinator": Antigravity coordinator does not run a pi session. Fork an existing pi worker instead.',
      );
    }
    const src = store.state.members[forkName];
    if (!src || !src.session_file) {
      throw new Error(`Cannot fork from "${fork}": no pi session file found.`);
    }
    const nodeId = src.node || 'local';
    const driver = this.nodes.getDriver(nodeId);
    if (!driver) {
      throw new Error(`Cannot fork from "${fork}": source node "${nodeId}" is not configured.`);
    }
    return { nodeId, driver, sessionFile: src.session_file };
  }

  /**
   * Spawn a single worker, n homogeneous copies (<name>-1..n), or a sharded/heterogeneous tasks[] group.
   */
  async addWorker({
    swarmId = null,
    sessionId = null,
    parent = COORDINATOR,
    name = null,
    brief = null,
    n = null,
    tasks = null,
    model = null,
    thinking = null,
    fork = null,
    workspace = null,
    node = null,
    title = null,
    repoRoot = null,
    fresh = false,
  }) {
    if (!this.socketPath && !this.ipcServer) {
      throw new Error('Hub IPC server is not started.');
    }

    const hasTasks = Array.isArray(tasks) && tasks.length > 0;
    const hasN = n !== null && n !== undefined;
    if (hasTasks && hasN) {
      throw new Error('Pass either "tasks" or "n", not both.');
    }
    if (hasN && (!Number.isInteger(n) || n < 1)) {
      throw new Error('"n" must be a positive integer.');
    }

    const topBrief = typeof brief === 'string' && brief.trim() ? brief.trim() : null;
    const topName = typeof name === 'string' && name.trim() ? name.trim() : null;
    if (!hasTasks && !topBrief) {
      throw new Error('A non-empty "brief" is required for action="add".');
    }

    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    const parentName = String(parent || COORDINATOR).toLowerCase();
    if (cleanTitle && parentName !== COORDINATOR) {
      throw new Error('Only coordinator can set the swarm title.');
    }

    const runtime = this.ensureSwarm({
      swarmId,
      sessionId: parentName === COORDINATOR ? sessionId : null,
      title: cleanTitle,
      repoRoot,
      preferFreshOnFinished: Boolean(cleanTitle),
      preferFreshOnTitleChange: parentName === COORDINATOR && Boolean(cleanTitle),
      fresh: parentName === COORDINATOR ? Boolean(fresh) : false,
    });
    const { store } = runtime;
    if (cleanTitle && store.state.title === 'pi-swarm') {
      store.state.title = cleanTitle;
      store.saveMembers();
    }

    const parentMember = store.state.members[parentName];
    if (!parentMember || parentMember.status === 'killed') {
      throw new Error(`Parent member "${parentName}" is not active.`);
    }

    const topModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const topThinking =
      thinking !== null && thinking !== undefined && String(thinking).trim()
        ? normalizeThinkingLevel(thinking)
        : null;
    const topWorkspace = workspace || 'inherit';
    const topNode = typeof node === 'string' && node.trim() ? node.trim() : null;
    if (!WORKSPACE_MODES.includes(topWorkspace)) {
      throw new Error(`Invalid workspace mode "${topWorkspace}". Use "inherit", "share", or "branch".`);
    }

    // Build the planned list of workers and validate ALL fields before creating anything.
    const specs = [];
    if (hasTasks) {
      for (let i = 0; i < tasks.length; i++) {
        const rawItem = tasks[i];
        if (typeof rawItem === 'string') {
          const slice = rawItem.trim();
          if (!slice) {
            throw new Error(`tasks[${i}] must be a non-empty string or task object.`);
          }
          if (!topName) {
            throw new Error(`A base "name" is required for string tasks[${i}].`);
          }
          const combinedBrief = topBrief
            ? `${topBrief}\n\nAssigned slice (${i + 1}/${tasks.length}):\n${slice}`
            : slice;
          specs.push({
            rawName: `${topName}-${i + 1}`,
            brief: combinedBrief,
            model: topModel,
            thinking: topThinking,
            workspace: topWorkspace,
            node: topNode,
            fork,
          });
        } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
          const itemName = typeof rawItem.name === 'string' && rawItem.name.trim() ? rawItem.name.trim() : null;
          const rawItemBrief =
            typeof rawItem.brief === 'string' && rawItem.brief.trim()
              ? rawItem.brief.trim()
              : typeof rawItem.task === 'string' && rawItem.task.trim()
                ? rawItem.task.trim()
                : null;
          const combinedBrief =
            topBrief && rawItemBrief
              ? `${topBrief}\n\nAssigned slice (${i + 1}/${tasks.length}):\n${rawItemBrief}`
              : rawItemBrief || topBrief;
          if (!combinedBrief) {
            throw new Error(`A non-empty "brief" is required for tasks[${i}].`);
          }
          const resolvedRawName = itemName || (topName ? `${topName}-${i + 1}` : null);
          if (!resolvedRawName) {
            throw new Error(`tasks[${i}] requires a "name" (or a top-level base "name").`);
          }
          const itemModel = typeof rawItem.model === 'string' && rawItem.model.trim() ? rawItem.model.trim() : null;
          const itemHasInlineThinking = Boolean(itemModel && parseModelSpec(itemModel).thinking);
          const itemThinking =
            rawItem.thinking !== null && rawItem.thinking !== undefined && String(rawItem.thinking).trim()
              ? rawItem.thinking
              : itemHasInlineThinking
                ? null
                : topThinking;
          const itemWorkspace = rawItem.workspace || topWorkspace;
          const itemNode = typeof rawItem.node === 'string' && rawItem.node.trim() ? rawItem.node.trim() : topNode;
          const itemFork = rawItem.fork !== undefined && rawItem.fork !== null ? rawItem.fork : fork;
          specs.push({
            rawName: resolvedRawName,
            brief: combinedBrief,
            model: itemModel || topModel,
            thinking: itemThinking,
            workspace: itemWorkspace,
            node: itemNode,
            fork: itemFork,
          });
        } else {
          throw new Error(`tasks[${i}] must be a non-empty string or task object.`);
        }
      }
    } else if (hasN && n > 1) {
      for (let i = 0; i < n; i++) {
        specs.push({
          rawName: `${topName || ''}-${i + 1}`,
          brief: topBrief,
          model: topModel,
          thinking: topThinking,
          workspace: topWorkspace,
          node: topNode,
          fork,
        });
      }
    } else {
      specs.push({
        rawName: topName,
        brief: topBrief,
        model: topModel,
        thinking: topThinking,
        workspace: topWorkspace,
        node: topNode,
        fork,
      });
    }

    const validatedNames = new Set();
    for (const spec of specs) {
      const check = validateWorkerName(spec.rawName);
      if (!check.ok) throw new Error(check.error);
      if (store.state.members[check.normalized] || validatedNames.has(check.normalized)) {
        throw new Error(`Member "${check.normalized}" already exists in swarm "${store.swarmId}".`);
      }
      if (!WORKSPACE_MODES.includes(spec.workspace)) {
        throw new Error(`Invalid workspace mode "${spec.workspace}" for "${check.normalized}". Use "inherit", "share", or "branch".`);
      }
      spec.name = check.normalized;
      spec.resolvedModel = this.#resolveModelWithThinking({
        model: spec.model,
        thinking: spec.thinking,
        baseFallback: store.state.default_model || DEFAULT_MODEL,
        defaultFn: () => this.#resolveDefaultWorkerModel(store, parentName),
      });
      spec.forkSource = this.#resolveForkSource(store, spec.fork);
      validatedNames.add(check.normalized);
    }

    const activeCount = this.#swarmWorkerCounts(runtime).active;
    if (activeCount + specs.length > this.maxWorkers) {
      throw new Error(
        `Cannot add ${specs.length} worker(s): active=${activeCount} + requested=${specs.length} would exceed PI_SWARM_MAX_WORKERS cap of ${this.maxWorkers}.`,
      );
    }

    // Assign target nodes up front using live/cached cluster counts so parallel batches balance cleanly.
    const plannedCounts = this.#activeCountsByNode();
    const parentNodeForHelper = parentName === COORDINATOR ? null : parentMember.node || 'local';
    if (this.nodes.hasRemoteNodes) {
      await this.nodes.probeAll({ force: false, activeCounts: plannedCounts });
    }
    for (const spec of specs) {
      const driver = await this.nodes.selectNode({
        requestedNode: spec.node,
        parentNodeId: parentNodeForHelper,
        workspace: spec.workspace,
        forkNodeId: spec.forkSource?.nodeId || null,
        activeCounts: plannedCounts,
        probeBeforeSelect: false,
      });
      spec.driver = driver;
      plannedCounts.set(driver.id, (plannedCounts.get(driver.id) || 0) + 1);
    }

    // Provision workspaces and append briefs in deterministic order, then start processes in parallel.
    const prepared = [];
    try {
      for (const spec of specs) {
        const driver = spec.driver;
        const branchName = `pi-swarm/${shortSwarmSlug(store.swarmId)}/${spec.name}`;
        // If parent is on a different remote node, sync from the hub's local repo_root instead of another host's remote path.
        const effectiveParentCwd =
          parentNodeForHelper && parentNodeForHelper !== driver.id ? store.state.repo_root : parentMember.cwd;
        const provisioned = await driver.provisionWorkspace({
          swarmId: store.swarmId,
          workerName: spec.name,
          mode: spec.workspace,
          localRepoRoot: store.state.repo_root,
          parentCwd: effectiveParentCwd,
          parentNodeId: parentNodeForHelper,
          targetPath: store.workspacePathFor(spec.name),
          branchName,
          localWorkspacesDir: store.workspacesDir,
          syncDirty: this.nodes.syncDirty,
        });

        const session = await driver.prepareSession({
          swarmId: store.swarmId,
          workerName: spec.name,
          localSessionsDir: store.sessionsDir,
          forkSource: spec.forkSource,
        });

        store.addMember(spec.name, {
          parent: parentName,
          node: driver.id,
          model: spec.resolvedModel,
          workspace: provisioned.workspace,
          cwd: provisioned.cwd,
          branch: provisioned.branch,
          remote_mirror: provisioned.remoteMirrorPath || null,
          base_sha: provisioned.baseSha || null,
          session_dir: session.sessionDir,
          session_file: session.sessionFile,
          status: 'working',
          last_read_seq: store.headSeq,
          last_nudged_seq: store.headSeq,
        });

        const briefText = spec.brief.toLowerCase().includes(`@${spec.name}`) ? spec.brief : `@${spec.name} ${spec.brief}`;
        const postEntry = store.appendPost(parentName, briefText);
        prepared.push({ spec, driver, provisioned, session, postEntry, effectiveParentCwd });
      }
    } catch (err) {
      for (const { spec, driver, provisioned, effectiveParentCwd } of prepared) {
        delete store.state.members[spec.name];
        await driver
          .removeWorkspace({
            swarmId: store.swarmId,
            workerName: spec.name,
            workspace: provisioned.workspace,
            parentCwd: effectiveParentCwd,
            cwd: provisioned.cwd,
            branch: provisioned.branch,
            localWorkspacesDir: store.workspacesDir,
            remoteMirrorPath: provisioned.remoteMirrorPath,
          })
          .catch(() => {});
      }
      if (prepared.length > 0) store.saveMembers();
      throw err;
    }

    const results = await this.#settleInBatches(
      prepared,
      this.spawnConcurrency,
      ({ spec, driver, provisioned, session, postEntry, effectiveParentCwd }) =>
        this.#bootPreparedWorker({
          runtime,
          driver,
          parentCwd: effectiveParentCwd,
          workerName: spec.name,
          provisioned,
          session,
          postEntry,
        }),
    );

    const firstFailure = results.find((r) => r.status === 'rejected');
    if (firstFailure) {
      // Roll back siblings started in this failed batch to prevent orphan worker processes.
      await Promise.allSettled(
        prepared.map(async ({ spec, driver, provisioned, effectiveParentCwd }, idx) => {
          if (results[idx].status !== 'fulfilled') return;
          const live = runtime.workers.get(spec.name);
          if (live) {
            await live.kill().catch(() => {});
            runtime.workers.delete(spec.name);
          }
          for (const [tok, info] of this.tokens.entries()) {
            if (info.swarmId === store.swarmId && info.memberName === spec.name) {
              this.tokens.delete(tok);
            }
          }
          runtime.pendingWake.delete(spec.name);
          runtime.pendingModelSwitch.delete(spec.name);
          delete store.state.members[spec.name];
          await driver
            .removeWorkspace({
              swarmId: store.swarmId,
              workerName: spec.name,
              workspace: provisioned.workspace,
              parentCwd: effectiveParentCwd,
              cwd: provisioned.cwd,
              branch: provisioned.branch,
              localWorkspacesDir: store.workspacesDir,
              remoteMirrorPath: provisioned.remoteMirrorPath,
            })
            .catch(() => {});
        }),
      );
      store.saveMembers();
      throw firstFailure.reason;
    }

    const spawned = results.map((r) => r.value);
    return specs.length > 1 ? { swarm_id: store.swarmId, workers: spawned } : spawned[0];
  }

  /** Run `mapFn` over `items` in sequential batches of `batchSize`, Promise.allSettled per batch, preserving order. */
  async #settleInBatches(items, batchSize, mapFn) {
    const size = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : items.length;
    const results = new Array(items.length);
    for (let start = 0; start < items.length; start += size) {
      const chunk = items.slice(start, start + size);
      const chunkResults = await Promise.allSettled(chunk.map((item, i) => mapFn(item, start + i)));
      for (let i = 0; i < chunkResults.length; i++) {
        results[start + i] = chunkResults[i];
      }
    }
    return results;
  }

  async #bootPreparedWorker({ runtime, driver, parentCwd, workerName, provisioned, session, postEntry }) {
    const { store } = runtime;
    try {
      await this.#startProcess(runtime, workerName, session.forkFromSession, session.skipLocalForkExistsCheck);
    } catch (err) {
      delete store.state.members[workerName];
      store.saveMembers();
      await driver
        .removeWorkspace({
          swarmId: store.swarmId,
          workerName,
          workspace: provisioned.workspace,
          parentCwd,
          cwd: provisioned.cwd,
          branch: provisioned.branch,
          localWorkspacesDir: store.workspacesDir,
          remoteMirrorPath: provisioned.remoteMirrorPath,
        })
        .catch(() => {});
      throw err;
    }

    await this.#deliverWakePrompt(runtime, workerName, { isInitial: true, initialPost: postEntry });

    const m = store.state.members[workerName];
    return {
      swarm_id: store.swarmId,
      name: workerName,
      parent: m.parent,
      node: m.node || 'local',
      model: m.model,
      workspace: m.workspace,
      cwd: m.cwd,
      branch: m.branch,
      ...(provisioned.dirtySnapshot ? { dirty_snapshot: true } : {}),
      status: m.status,
      brief_seq: postEntry.seq,
    };
  }

  async #startProcess(runtime, workerName, forkFromSession = null, skipLocalForkExistsCheck = false) {
    const { store, workers } = runtime;
    const member = store.state.members[workerName];
    if (!member || member.status === 'killed') {
      throw new Error(`Member "${workerName}" cannot be started.`);
    }

    const nodeId = member.node || 'local';
    const driver = this.nodes.getDriver(nodeId);
    if (!driver) {
      throw new Error(`Node "${nodeId}" for worker "${workerName}" is not configured in this hub.`);
    }

    for (const [tok, info] of this.tokens.entries()) {
      if (info.swarmId === store.swarmId && info.memberName === workerName) {
        this.tokens.delete(tok);
      }
    }

    const token = randomBytes(24).toString('hex');
    this.tokens.set(token, { swarmId: store.swarmId, memberName: workerName });

    const worker = new PiWorker({
      swarmId: store.swarmId,
      title: store.state.title,
      memberName: workerName,
      parent: member.parent,
      nodeId: driver.id,
      workspace: member.workspace,
      branch: member.branch,
      cwd: member.cwd,
      model: member.model,
      sessionDir: member.session_dir || store.sessionsDir,
      sessionFile: member.session_file,
      forkFromSession,
      skipLocalForkExistsCheck: skipLocalForkExistsCheck || driver.transport === 'ssh',
      socketPath: this.socketPath,
      token,
      piBinary: driver.piBinary || this.piBinary,
      prepareLaunch: (ctx) =>
        driver.prepareWorkerLaunch({
          ...ctx,
          ipcServer: this.ipcServer,
          socketPath: this.socketPath,
        }),
      ...(this.extensionPath ? { extensionPath: this.extensionPath } : {}),
      ...(this.requestTimeoutMs != null ? { requestTimeoutMs: this.requestTimeoutMs } : {}),
      ...(this.abortGraceMs != null ? { abortGraceMs: this.abortGraceMs } : {}),
    });

    worker.on('working', () => {
      if (store.state.members[workerName]?.status === 'killed') return;
      store.updateMember(workerName, { status: 'working', activity: 'thinking' });
    });

    worker.on('activity', ({ summary }) => {
      if (store.state.members[workerName]?.status === 'killed') return;
      store.updateMember(workerName, { status: 'working', activity: summary });
    });

    worker.on('settled', (info) => {
      void this.#onWorkerSettled(runtime, workerName, info);
    });

    worker.on('exit', (info) => {
      this.#onWorkerExit(runtime, workerName, worker, info);
    });

    workers.set(workerName, worker);

    try {
      await worker.start();
      if (worker.sessionFile && worker.sessionFile !== member.session_file) {
        store.updateMember(workerName, { session_file: worker.sessionFile });
      }
    } catch (err) {
      workers.delete(workerName);
      this.tokens.delete(token);
      await worker.kill().catch(() => {});
      throw err;
    }

    return worker;
  }

  /** Acquire a turn-dispatch slot, queuing FIFO when PI_SWARM_MAX_CONCURRENT_TURNS (>0) is saturated. */
  async #acquireTurnSlot(runtime) {
    const cap = this.maxConcurrentTurns;
    if (cap > 0 && runtime.activeTurns >= cap) {
      await new Promise((resolve) => runtime.turnQueue.push(resolve));
    }
    runtime.activeTurns += 1;
    if (runtime.activeTurns > runtime.metrics.peak_concurrent_turns) {
      runtime.metrics.peak_concurrent_turns = runtime.activeTurns;
    }
  }

  /** Release a turn-dispatch slot and wake the next FIFO-queued waiter, if any. */
  #releaseTurnSlot(runtime) {
    runtime.activeTurns = Math.max(0, runtime.activeTurns - 1);
    const next = runtime.turnQueue.shift();
    if (next) next();
  }

  async #deliverWakePrompt(runtime, workerName, { isInitial = false, initialPost = null } = {}) {
    const { store, workers, pendingWake } = runtime;
    const member = store.state.members[workerName];
    if (!member || member.status === 'killed') return;

    let worker = workers.get(workerName);
    if (!worker || !worker.alive) {
      try {
        worker = await this.#startProcess(runtime, workerName, null);
      } catch (err) {
        store.updateMember(workerName, { status: 'stopped', activity: null });
        this.#emitSystem(runtime, `@${member.parent || COORDINATOR} [SYSTEM] Failed to start @${workerName}: ${err.message}`);
        return;
      }
    }

    if (worker.isWorking) {
      pendingWake.set(workerName, store.headSeq);
      return;
    }

    const since = Math.max(member.last_read_seq || 0, member.last_nudged_seq || 0);
    const unread =
      isInitial && initialPost
        ? [initialPost]
        : store.messages.filter((m) => m.seq > since && m.agent !== workerName);

    if (unread.length === 0) {
      pendingWake.delete(workerName);
      return;
    }

    const maxSeq = unread[unread.length - 1].seq;
    pendingWake.delete(workerName);

    const rosterLine = Object.entries(store.state.members)
      .filter(([, m]) => m.status !== 'killed')
      .map(([n]) => n)
      .join(', ');

    const header = isInitial
      ? `You joined swarm "${store.state.title}" (${store.swarmId}) as "${workerName}". Active members: ${rosterLine}.\n\nAssignment:`
      : `New board message(s) for "${workerName}". Active members: ${rosterLine}:`;

    const promptText = `${header}\n\n${formatPostsForPrompt(unread)}\n\nReply via \`swarm_post\` with explicit @mentions when needed, then end your turn to return to \`waiting\`.`;

    // New prompt: allow exactly one cancellation notice for it.
    runtime.cancelNotified?.delete(workerName);

    const prevLastReadSeq = member.last_read_seq || 0;
    const prevLastNudgedSeq = member.last_nudged_seq || 0;

    store.updateMember(workerName, {
      status: 'working',
      last_nudged_seq: maxSeq,
      last_read_seq: Math.max(prevLastReadSeq, maxSeq),
      activity: isInitial ? 'starting' : 'processing update',
    });

    await this.#acquireTurnSlot(runtime);
    try {
      await worker.prompt(promptText);
      runtime.metrics.turns_completed += 1;
    } catch (err) {
      // Failed/timed-out wake: restore prior read/nudge markers so unread messages are never
      // silently dropped -- the next settle/mention will see them as unread again.
      const curForRestore = store.state.members[workerName];
      if (curForRestore && curForRestore.status !== 'killed') {
        store.updateMember(workerName, { last_read_seq: prevLastReadSeq, last_nudged_seq: prevLastNudgedSeq });
      }
      if (err?.timedOut || err?.retryBlocked || err?.cancelReason) {
        // Single attempt, zero retries: never replay the wake.
        runtime.metrics.turns_timed_out += 1;
        pendingWake.delete(workerName);
        const cur = store.state.members[workerName];
        if (cur && cur.status !== 'killed') {
          store.updateMember(workerName, { status: worker.alive ? 'waiting' : 'stopped', activity: null });
        }
        this.#emitCancelNotice(runtime, workerName, err.message || err.cancelReason);
        this.#notifyWaiters(runtime);
        return;
      }
      runtime.metrics.turns_failed += 1;
      store.updateMember(workerName, { status: worker.alive ? 'waiting' : 'stopped', activity: null });
      this.#emitSystem(runtime, `@${member.parent || COORDINATOR} [SYSTEM] Prompt to @${workerName} failed: ${err.message}`);
    } finally {
      this.#releaseTurnSlot(runtime);
    }
  }

  /** Emit at most one cancellation [SYSTEM] notice per prompt. Returns true if emitted. */
  #emitCancelNotice(runtime, workerName, detail) {
    if (!runtime.cancelNotified) runtime.cancelNotified = new Set();
    if (runtime.cancelNotified.has(workerName)) return false;
    runtime.cancelNotified.add(workerName);
    const member = runtime.store.state.members[workerName];
    if (!member || member.status === 'killed') return false;
    this.#emitSystem(
      runtime,
      `@${member.parent || COORDINATOR} [SYSTEM] Worker @${workerName} cancelled: ${detail || 'request cancelled (no retry)'}`,
    );
    return true;
  }

  async #onWorkerSettled(runtime, workerName, info = {}) {
    const { error } = info;
    const { store, pendingWake, pendingModelSwitch } = runtime;
    const member = store.state.members[workerName];
    if (!member || member.status === 'killed') return;

    if (info.timedOut || info.retryBlocked) {
      // Single attempt, zero retries: drop any queued wake / resume instead of replaying it.
      pendingWake.delete(workerName);
      pendingModelSwitch.delete(workerName);
      store.updateMember(workerName, { status: 'waiting', activity: null });
      this.#emitCancelNotice(runtime, workerName, error || info.cancelReason);
      this.#notifyWaiters(runtime);
      return;
    }

    store.updateMember(workerName, { status: 'waiting', activity: null });

    if (error) {
      this.#emitSystem(runtime, `@${member.parent || COORDINATOR} [SYSTEM] Worker @${workerName} error: ${error}`);
    }

    // Apply deferred self-model-switch before waking on queued board messages.
    const queuedSwitch = pendingModelSwitch.get(workerName);
    if (queuedSwitch) {
      pendingModelSwitch.delete(workerName);
      try {
        await this.#applyModelSwitch(runtime, workerName, queuedSwitch.model, queuedSwitch.reason);
        return;
      } catch (err) {
        this.#emitSystem(
          runtime,
          `@${member.parent || COORDINATOR} [SYSTEM] Model switch for @${workerName} failed: ${err.message}`,
        );
      }
    }

    const queuedSeq = pendingWake.get(workerName) || 0;
    if (queuedSeq > (member.last_nudged_seq || 0)) {
      await this.#deliverWakePrompt(runtime, workerName);
      return;
    }

    this.#notifyWaiters(runtime);
  }

  #onWorkerExit(runtime, workerName, workerRef, info = {}) {
    const { code, signal, killed, error, stderr } = info;
    const { store, workers, pendingWake, pendingModelSwitch } = runtime;
    if (workers.get(workerName) === workerRef) {
      workers.delete(workerName);
    }
    const member = store.state.members[workerName];
    if (!member || member.status === 'killed') return;

    if (info.timedOut || info.retryBlocked) {
      // Force-kill fallback after abort grace: never retry or auto-revive.
      pendingWake.delete(workerName);
      pendingModelSwitch.delete(workerName);
      store.updateMember(workerName, { status: 'stopped', activity: null });
      this.#emitCancelNotice(runtime, workerName, error || info.cancelReason);
      this.#notifyWaiters(runtime);
      return;
    }

    if (killed) return;

    store.updateMember(workerName, { status: 'stopped', activity: null });
    const detail = error || `exited (code=${code}, signal=${signal})${stderr ? `: ${stderr.trim().slice(-300)}` : ''}`;
    this.#emitSystem(runtime, `@${member.parent || COORDINATOR} [SYSTEM] Worker @${workerName} stopped: ${detail}`);
  }

  /**
   * Switch a waiting/stopped worker (or self) to another model and/or thinking level
   * keeping its conversation, telling it of the switch so it resumes unfinished work.
   */
  async switchModel({
    swarmId = null,
    sessionId = null,
    requester = COORDINATOR,
    name = null,
    model = null,
    thinking = null,
    reason = null,
  }) {
    const hasModel = typeof model === 'string' && Boolean(model.trim());
    const hasThinking = thinking !== null && thinking !== undefined && Boolean(String(thinking).trim());
    if (!hasModel && !hasThinking) {
      throw new Error('A non-empty "model" or "thinking" is required for action="model".');
    }

    const reqName = String(requester || COORDINATOR).toLowerCase();
    const targetName = name ? String(name).trim().toLowerCase() : reqName;

    const runtime = this.#requireSwarm(swarmId, reqName === COORDINATOR ? sessionId : null);
    const { store } = runtime;

    if (targetName === COORDINATOR) {
      if (reqName !== COORDINATOR) {
        throw new Error('Only coordinator can update the swarm default model.');
      }
      const modelSpec = this.#resolveModelWithThinking({
        model,
        thinking,
        baseFallback: store.state.default_model || DEFAULT_MODEL,
      });
      store.state.default_model = modelSpec;
      store.saveMembers();
      return {
        swarm_id: store.swarmId,
        name: COORDINATOR,
        default_model: modelSpec,
        note: 'Updated swarm default_model for future workers; coordinator model is controlled by Antigravity.',
      };
    }

    const member = store.state.members[targetName];
    if (!member) {
      throw new Error(`Unknown worker "${targetName}".`);
    }
    if (member.status === 'killed') {
      throw new Error(`Worker "${targetName}" is killed and cannot switch models.`);
    }
    if (reqName !== COORDINATOR && targetName !== reqName && member.parent !== reqName) {
      throw new Error(`Permission denied: "${reqName}" may only switch model for itself or workers it added.`);
    }

    const modelSpec = this.#resolveModelWithThinking({
      model,
      thinking,
      baseFallback: member.model || store.state.default_model || DEFAULT_MODEL,
    });

    if (this.#isMemberWorking(runtime, targetName)) {
      if (targetName === reqName) {
        runtime.pendingModelSwitch.set(targetName, { model: modelSpec, reason: reason || null });
        return {
          swarm_id: store.swarmId,
          name: targetName,
          model: modelSpec,
          pending: true,
          note: 'End this turn to switch models and automatically resume on the new model.',
        };
      }
      throw new Error(`Worker "${targetName}" is currently working; wait until it is waiting before switching models.`);
    }

    const resolvedModel = await this.#applyModelSwitch(runtime, targetName, modelSpec, reason);
    return {
      swarm_id: store.swarmId,
      name: targetName,
      model: resolvedModel,
      status: store.state.members[targetName].status,
    };
  }

  async #applyModelSwitch(runtime, workerName, modelSpec, reason = null) {
    const { store, workers } = runtime;
    let worker = workers.get(workerName);
    let resolvedModel = modelSpec;

    if (worker && worker.alive) {
      resolvedModel = await worker.setModel(modelSpec);
      store.updateMember(workerName, { model: resolvedModel });
    } else {
      store.updateMember(workerName, { model: modelSpec });
      worker = await this.#startProcess(runtime, workerName, null);
    }

    const notice = [
      `Your model has been switched to "${resolvedModel}"${reason ? ` (reason: ${reason})` : ''}.`,
      'Your conversation history is preserved. Resume any unfinished work on this model, or report status via `swarm_post` if nothing remains.',
    ].join(' ');

    store.updateMember(workerName, { status: 'working', activity: 'resuming on new model' });
    await worker.prompt(notice);
    return resolvedModel;
  }

  /**
   * Post a message on the shared board and wake matching non-killed workers (reviving stopped ones).
   */
  async postMessage({ swarmId = null, sessionId = null, agent = COORDINATOR, text }) {
    if (typeof text !== 'string' || !text.trim()) {
      throw new Error('Post "text" must be a non-empty string.');
    }

    const sender = String(agent).toLowerCase();
    const runtime = this.#requireSwarm(swarmId, sender === COORDINATOR ? sessionId : null);
    const { store } = runtime;

    const senderMember = store.state.members[sender];
    if (!senderMember) {
      throw new Error(`Unknown member "${sender}".`);
    }
    if (senderMember.status === 'killed') {
      throw new Error(`Member "${sender}" is killed and cannot post.`);
    }

    const entry = store.appendPost(sender, text.trim());
    store.markRead(sender, entry.seq);

    const woken = [];
    const wakePromises = [];
    for (const [targetName, target] of Object.entries(store.state.members)) {
      if (targetName === COORDINATOR || targetName === sender || target.status === 'killed') continue;
      if (!entry.all && !entry.mentions.includes(targetName)) continue;

      woken.push(targetName);
      const live = runtime.workers.get(targetName);
      if ((live && live.isWorking) || target.status === 'working') {
        runtime.pendingWake.set(targetName, entry.seq);
      } else {
        wakePromises.push(this.#deliverWakePrompt(runtime, targetName));
      }
    }

    if (wakePromises.length > 0) {
      await Promise.allSettled(wakePromises);
    }

    this.#notifyWaiters(runtime);

    return {
      seq: entry.seq,
      agent: entry.agent,
      mentions: entry.mentions,
      all: entry.all,
      woken,
    };
  }

  readBoard({ swarmId = null, sessionId = null, reader = COORDINATOR, sinceSeq = null, limit = 50 } = {}) {
    const readerName = String(reader).toLowerCase();
    const runtime = this.#requireSwarm(swarmId, readerName === COORDINATOR ? sessionId : null);
    const { store } = runtime;
    const member = store.state.members[readerName];
    const effectiveSince =
      typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) ? sinceSeq : member?.last_read_seq || 0;

    const posts = store.readPosts({
      sinceSeq: effectiveSince,
      limit: typeof limit === 'number' && limit > 0 ? limit : 50,
    });

    if (member) {
      const latest = posts.length > 0 ? posts[posts.length - 1].seq : store.headSeq;
      store.markRead(readerName, latest);
    }

    return {
      swarm_id: store.swarmId,
      head_seq: store.headSeq,
      since_seq: effectiveSince,
      messages: posts,
    };
  }

  getStatus({ swarmId = null, sessionId = null } = {}) {
    const runtime = this.#resolveSwarm({ swarmId, sessionId, allowEmpty: true });
    if (!runtime) {
      return {
        swarm_id: null,
        title: null,
        repo_root: null,
        default_model: DEFAULT_MODEL,
        head_seq: 0,
        members: [],
        metrics: { turns_completed: 0, turns_failed: 0, turns_timed_out: 0, queued_wakes: 0, peak_concurrent_turns: 0 },
      };
    }

    const { store, workers } = runtime;
    const now = Date.now();
    const members = [];

    for (const [name, m] of Object.entries(store.state.members)) {
      const live = workers.get(name);
      let status = m.status;
      if (name !== COORDINATOR && status !== 'killed') {
        if (live && live.alive) {
          status = live.isWorking ? 'working' : 'waiting';
        } else {
          status = 'stopped';
        }
      }

      const idleSeconds =
        status === 'working' && live && live.lastEventAt > 0
          ? Math.max(0, Math.floor((now - live.lastEventAt) / 1000))
          : null;

      members.push({
        name,
        node: m.node || 'local',
        model: m.model,
        status,
        parent: m.parent,
        workspace: m.workspace,
        cwd: m.cwd,
        ...(m.branch ? { branch: m.branch } : {}),
        ...(status === 'working' && (live?.activity || m.activity) ? { activity: live?.activity || m.activity } : {}),
        ...(idleSeconds !== null ? { idle_seconds: idleSeconds } : {}),
      });
    }

    const activeCounts = this.#activeCountsByNode();
    return {
      swarm_id: store.swarmId,
      title: store.state.title,
      repo_root: store.state.repo_root,
      default_model: store.state.default_model,
      ...(store.state.owner_session ? { owner_session: store.state.owner_session } : {}),
      head_seq: store.headSeq,
      members,
      ...(this.nodes.isMultiNode()
        ? {
            nodes: this.nodes.getNodesSummary({ activeCounts }),
            node_policy: this.nodes.policy,
          }
        : {}),
      metrics: {
        turns_completed: runtime.metrics.turns_completed,
        turns_failed: runtime.metrics.turns_failed,
        turns_timed_out: runtime.metrics.turns_timed_out,
        queued_wakes: runtime.pendingWake.size,
        peak_concurrent_turns: runtime.metrics.peak_concurrent_turns,
      },
    };
  }

  #isMemberWorking(runtime, name) {
    const m = runtime.store.state.members[name];
    if (!m || m.status === 'killed') return false;
    const live = runtime.workers.get(name);
    return Boolean((live && live.isWorking) || m.status === 'working');
  }

  #checkWaitSatisfied(runtime, waiter) {
    const { store } = runtime;
    const { mode, sinceSeq, workingAtStart, waitFor } = waiter;
    const newMsgs = store.messages.filter((m) => m.seq > sinceSeq && m.agent !== COORDINATOR);
    const hasSystemMsg = newMsgs.some((m) => m.agent === SYSTEM);
    const mentionsCoord = (m) => m.all || (Array.isArray(m.mentions) && m.mentions.includes(COORDINATOR));
    const hasCoordMention = newMsgs.some((m) => m.agent === SYSTEM || mentionsCoord(m));
    const hasBlockedCoordMsg = newMsgs.some((m) => m.agent !== SYSTEM && mentionsCoord(m) && isBlockedMessage(m.text));

    const activeWorkers = Object.entries(store.state.members)
      .filter(([name, m]) => name !== COORDINATOR && m.status !== 'killed')
      .map(([name]) => name);
    const allIdle =
      waitFor && waitFor.size > 0
        ? [...waitFor].every((name) => !this.#isMemberWorking(runtime, name))
        : activeWorkers.length > 0 && activeWorkers.every((name) => !this.#isMemberWorking(runtime, name));
    const anySettled =
      workingAtStart.size > 0 && [...workingAtStart].some((name) => !this.#isMemberWorking(runtime, name));

    if (mode === 'any') {
      if (newMsgs.length > 0) return { done: true, reason: 'new_post' };
      if (anySettled) return { done: true, reason: 'worker_settled' };
      if (allIdle) return { done: true, reason: 'all_idle' };
      return { done: false };
    }

    if (mode === 'all_idle') {
      if (hasSystemMsg) return { done: true, reason: 'system_notice' };
      if (hasBlockedCoordMsg) return { done: true, reason: 'blocked' };
      if (allIdle) return { done: true, reason: 'all_idle' };
      return { done: false };
    }

    if (hasCoordMention) return { done: true, reason: 'mentioned_coordinator' };
    if (allIdle) return { done: true, reason: 'all_idle' };
    return { done: false };
  }

  #notifyWaiters(runtime) {
    for (const waiter of [...runtime.waiters]) {
      const check = this.#checkWaitSatisfied(runtime, waiter);
      if (check.done) {
        waiter.cleanup();
        waiter.resolve(check.reason);
      }
    }
  }

  /**
   * Wait for board updates or worker settlement without tight polling.
   */
  async waitForEvent({
    swarmId = null,
    sessionId = null,
    mode = 'auto',
    timeoutSeconds = DEFAULT_WAIT_SECONDS,
    sinceSeq = null,
    waitFor = null,
    signal = null,
  } = {}) {
    const runtime = this.#requireSwarm(swarmId, sessionId);
    const { store } = runtime;
    const coord = store.state.members[COORDINATOR];
    const effectiveSince =
      typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) ? sinceSeq : coord?.last_read_seq || 0;
    const rawTimeout = Number(timeoutSeconds);
    const clampedSec = Math.max(
      0.05,
      Math.min(MAX_WAIT_SECONDS, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_WAIT_SECONDS),
    );
    const waitMode = mode === 'any' || mode === 'all_idle' ? mode : 'auto';
    let waitForSet = null;
    if (Array.isArray(waitFor) && waitFor.length > 0) {
      const normalized = waitFor.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean);
      const unknown = normalized.filter((n) => n === COORDINATOR || !store.state.members[n]);
      if (unknown.length > 0) {
        throw new Error(`Unknown worker(s) in wait_for: ${unknown.join(', ')}.`);
      }
      if (normalized.length > 0) {
        waitForSet = new Set(normalized);
      }
    }

    const workingAtStart = new Set(
      Object.entries(store.state.members)
        .filter(([name, m]) => name !== COORDINATOR && m.status !== 'killed' && this.#isMemberWorking(runtime, name))
        .map(([name]) => name),
    );

    const spec = { mode: waitMode, sinceSeq: effectiveSince, workingAtStart, waitFor: waitForSet };
    const immediate = signal?.aborted
      ? { done: true, reason: 'cancelled' }
      : this.#checkWaitSatisfied(runtime, spec);

    let reason = immediate.done ? immediate.reason : null;
    let timedOut = false;

    if (!reason) {
      reason = await new Promise((resolve) => {
        const waiter = { ...spec, resolve, timer: null, cleanup: null };
        const onAbort = () => {
          waiter.cleanup();
          resolve('cancelled');
        };
        waiter.cleanup = () => {
          runtime.waiters.delete(waiter);
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        waiter.timer = setTimeout(() => {
          waiter.cleanup();
          timedOut = true;
          resolve('timeout');
        }, clampedSec * 1000);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        runtime.waiters.add(waiter);
      });
    }

    const newMessages = store.messages.filter((m) => m.seq > effectiveSince);
    if (reason !== 'cancelled' && reason !== 'shutdown') {
      store.markRead(COORDINATOR, store.headSeq);
    }

    return {
      swarm_id: store.swarmId,
      reason,
      timed_out: timedOut,
      since_seq: effectiveSince,
      head_seq: store.headSeq,
      new_messages: newMessages,
      status: this.getStatus({ swarmId: store.swarmId }),
    };
  }

  /**
   * Fetch committed Git branches from one or all remote workers back into the Hub's local repository.
   */
  async syncWorker({ swarmId = null, sessionId = null, name = null, all = false } = {}) {
    const runtime = this.#requireSwarm(swarmId, sessionId);
    const { store } = runtime;

    if (all) {
      const targets = Object.entries(store.state.members)
        .filter(([memberName, m]) => memberName !== COORDINATOR && m.status !== 'killed' && m.branch)
        .map(([memberName]) => memberName);
      const results = await Promise.all(
        targets.map(async (memberName) => {
          try {
            return await this.syncWorker({ swarmId: store.swarmId, name: memberName });
          } catch (err) {
            return {
              swarm_id: store.swarmId,
              name: memberName,
              synced: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );
      return { swarm_id: store.swarmId, synced_all: true, results };
    }

    const workerName = String(name || '').trim().toLowerCase();
    const member = store.state.members[workerName];
    if (!member || workerName === COORDINATOR) {
      throw new Error(`Unknown worker "${name}". Pass a worker "name" or "all": true.`);
    }
    const driver = this.nodes.getDriver(member.node || 'local');
    if (!driver) {
      throw new Error(`Node "${member.node}" for worker "${workerName}" is not configured.`);
    }
    const res = await driver.syncWorkspaceBack({
      swarmId: store.swarmId,
      workerName,
      localRepoRoot: store.state.repo_root,
      workspace: member.workspace,
      cwd: member.cwd,
      branch: member.branch,
      remoteMirrorPath: member.remote_mirror,
      baseSha: member.base_sha,
    });
    return {
      swarm_id: store.swarmId,
      name: workerName,
      ...res,
    };
  }

  /**
   * Permanently terminate a worker (and delete its own workspace).
   * Killing a worker does not kill its helpers.
   */
  async killWorker({ swarmId = null, sessionId = null, requester = COORDINATOR, name = null, all = false }) {
    const reqName = String(requester || COORDINATOR).toLowerCase();
    const runtime = this.#requireSwarm(swarmId, reqName === COORDINATOR ? sessionId : null);
    const { store, workers } = runtime;

    if (all) {
      if (reqName !== COORDINATOR) {
        throw new Error('Only coordinator can kill all workers.');
      }
      const activeNames = Object.keys(store.state.members).filter(
        (memberName) => memberName !== COORDINATOR && store.state.members[memberName].status !== 'killed',
      );
      const killed = await Promise.all(
        activeNames.map((memberName) =>
          this.killWorker({ swarmId: store.swarmId, requester: COORDINATOR, name: memberName }),
        ),
      );
      return { swarm_id: store.swarmId, killed_all: true, killed };
    }

    const workerName = String(name || '').trim().toLowerCase();
    const member = store.state.members[workerName];
    if (!member || workerName === COORDINATOR) {
      throw new Error(`Unknown worker "${name}".`);
    }
    if (reqName !== COORDINATOR && member.parent !== reqName) {
      throw new Error(
        `Permission denied: "${reqName}" can only kill workers it added (parent of "${workerName}" is "${member.parent}").`,
      );
    }

    const live = workers.get(workerName);
    if (live) {
      await live.kill();
      workers.delete(workerName);
    }

    for (const [tok, info] of this.tokens.entries()) {
      if (info.swarmId === store.swarmId && info.memberName === workerName) {
        this.tokens.delete(tok);
      }
    }
    runtime.pendingWake.delete(workerName);
    runtime.pendingModelSwitch.delete(workerName);

    const driver = this.nodes.getDriver(member.node || 'local');

    // Best-effort auto-fetch of remote worker's committed branch before removing remote workspace.
    let preKillSync = null;
    if (driver && driver.transport === 'ssh' && member.branch && store.state.repo_root) {
      try {
        preKillSync = await driver.syncWorkspaceBack({
          swarmId: store.swarmId,
          workerName,
          localRepoRoot: store.state.repo_root,
          workspace: member.workspace,
          cwd: member.cwd,
          branch: member.branch,
          remoteMirrorPath: member.remote_mirror,
          baseSha: member.base_sha,
        });
      } catch (err) {
        preKillSync = { synced: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    store.updateMember(workerName, { status: 'killed', activity: null });

    const parentCwd = store.state.members[member.parent]?.cwd || store.state.repo_root;
    const workspaceCleanup = driver
      ? await driver.removeWorkspace({
          swarmId: store.swarmId,
          workerName,
          workspace: member.workspace,
          parentCwd,
          cwd: member.cwd,
          branch: member.branch,
          localWorkspacesDir: store.workspacesDir,
          remoteMirrorPath: member.remote_mirror,
        })
      : { removed: false };

    this.#notifyWaiters(runtime);

    return {
      swarm_id: store.swarmId,
      name: workerName,
      node: member.node || 'local',
      status: 'killed',
      ...(workspaceCleanup.removed ? { workspace_removed: true } : {}),
      ...(preKillSync ? { sync: preKillSync } : {}),
    };
  }

  /**
   * Stop all live worker processes on server exit (leaving non-killed workers as "stopped" to revive later).
   */
  async shutdown() {
    const kills = [];
    for (const runtime of this.swarms.values()) {
      for (const waiter of [...runtime.waiters]) {
        waiter.cleanup();
        waiter.resolve('shutdown');
      }
      runtime.waiters.clear();
      for (const [name, worker] of runtime.workers.entries()) {
        kills.push(
          worker.kill().finally(() => {
            const m = runtime.store.state.members[name];
            if (m && m.status !== 'killed') {
              runtime.store.updateMember(name, { status: 'stopped', activity: null });
            }
          }),
        );
      }
      runtime.workers.clear();
    }
    this.tokens.clear();
    await Promise.allSettled(kills);
    await this.nodes.close().catch(() => {});
  }
}
