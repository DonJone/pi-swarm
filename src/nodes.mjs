/**
 * Node registry, configuration loader, and multi-node scheduler for pi-swarm.
 *
 * Backward-compatible defaults:
 * - No remote nodes configured -> single implicit "local" node (identical to single-host pi-swarm).
 * - One or more SSH nodes configured -> "local" defaults to disabled (`include_local: false`) so
 *   low-RAM coordinator machines act purely as lightweight Hub unless explicitly opted in.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LocalNodeDriver } from './drivers/local-driver.mjs';
import { SshNodeDriver } from './drivers/ssh-driver.mjs';
import { resolvePiBinary } from './pi-worker.mjs';
import { SYNC_DIRTY_MODES } from './workspace.mjs';

export const SCHEDULING_POLICIES = Object.freeze(['least_loaded', 'most_memory', 'round_robin']);
export const IPC_MODES = Object.freeze(['tunnel', 'tcp']);

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_NODE_IDS = new Set(['auto', 'all']);
const HOST_INVALID_RE = /[\s\u0000-\u001F\u007F/@]/;
const USER_INVALID_RE = /[\s\u0000-\u001F\u007F/@:]/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REVERSE_FORWARD_RE = /^(?:(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\]):)?\d{1,5}:(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\]):\d{1,5}$/;

function normalizeReverseForwards(raw, nodeId) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const spec = String(item ?? '').trim();
    if (!spec) continue;
    if (spec.startsWith('-') || !REVERSE_FORWARD_RE.test(spec)) {
      throw new Error(
        `Invalid reverse_forwards entry "${item}" on node "${nodeId}". Expected "[bind_addr:]remote_port:local_host:local_port".`,
      );
    }
    out.push(spec);
  }
  return out;
}

export function validateNodeId(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!normalized || !NODE_ID_RE.test(normalized)) {
    throw new Error(`Invalid node id "${raw}". Use lowercase [a-z0-9_-], starting with a-z or 0-9, max 32 chars.`);
  }
  if (RESERVED_NODE_IDS.has(normalized)) {
    throw new Error(`Node id "${normalized}" is reserved.`);
  }
  return normalized;
}

function validateHost(raw, nodeId) {
  const host = String(raw ?? '').trim();
  if (!host || host.startsWith('-') || HOST_INVALID_RE.test(host)) {
    throw new Error(`Invalid host "${raw}" for SSH node "${nodeId}".`);
  }
  return host;
}

function validateUser(raw, nodeId) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const user = String(raw).trim();
  if (user.startsWith('-') || USER_INVALID_RE.test(user)) {
    throw new Error(`Invalid SSH user "${raw}" for node "${nodeId}".`);
  }
  return user;
}

function validatePort(raw, nodeId) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid SSH port "${raw}" for node "${nodeId}" (must be 1-65535).`);
  }
  return n;
}

function parseEndpointSpec(raw, { nodeId, defaultUser = null, defaultPort = null, defaultOptions = [], isLast = true }) {
  if (typeof raw === 'string') {
    const spec = raw.trim();
    if (!spec) throw new Error(`Empty SSH endpoint on node "${nodeId}".`);
    let user = defaultUser;
    let hostPort = spec;
    const at = spec.lastIndexOf('@');
    if (at > 0) {
      user = spec.slice(0, at);
      hostPort = spec.slice(at + 1);
    }
    let host = hostPort;
    let port = defaultPort;
    if (hostPort.startsWith('[')) {
      const close = hostPort.indexOf(']');
      if (close > 0) {
        host = hostPort.slice(1, close);
        const rest = hostPort.slice(close + 1);
        if (rest.startsWith(':')) port = validatePort(rest.slice(1), nodeId);
      }
    } else {
      const colon = hostPort.lastIndexOf(':');
      if (colon > 0 && hostPort.indexOf(':') === colon) {
        host = hostPort.slice(0, colon);
        port = validatePort(hostPort.slice(colon + 1), nodeId);
      }
    }
    return {
      host: validateHost(host, nodeId),
      user: validateUser(user, nodeId),
      port,
      label: null,
      ssh_options: [...defaultOptions],
      connect_timeout: isLast ? 10 : 3,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid SSH endpoint on node "${nodeId}": must be a string or object.`);
  }
  const host = validateHost(raw.host, nodeId);
  const user = raw.user !== undefined ? validateUser(raw.user, nodeId) : defaultUser;
  const port = raw.port !== undefined ? validatePort(raw.port, nodeId) : defaultPort;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 32) : null;
  const opts = Array.isArray(raw.ssh_options)
    ? raw.ssh_options.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [...defaultOptions];
  const rawTimeout = raw.connect_timeout;
  const connectTimeout =
    rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== ''
      ? Math.max(1, Math.min(60, Math.trunc(Number(rawTimeout)) || (isLast ? 10 : 3)))
      : isLast
        ? 10
        : 3;
  return { host, user, port, label, ssh_options: opts, connect_timeout: connectTimeout };
}

function validatePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${label} "${raw}" (must be a non-negative integer).`);
  }
  return n;
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  for (const t of raw) {
    if (typeof t !== 'string') continue;
    const clean = t.trim().toLowerCase();
    if (clean) seen.add(clean);
  }
  return [...seen];
}

function normalizeEnvMap(raw, nodeId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ENV_KEY_RE.test(k)) {
      throw new Error(`Invalid env variable name "${k}" on node "${nodeId}".`);
    }
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

function normalizeRepoMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
      out[resolve(k.trim())] = v.trim();
    }
  }
  return out;
}

function sanitizeNodeIdFromHost(host, index) {
  const cleaned = String(host || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 24);
  if (cleaned && NODE_ID_RE.test(cleaned) && !RESERVED_NODE_IDS.has(cleaned)) {
    return cleaned;
  }
  return `node-${index + 1}`;
}

/**
 * Parse compact PI_SWARM_NODES shorthand:
 *   "linux-1=user@192.168.1.101:22,linux-2=user@192.168.1.102"
 *   or JSON string (array of nodes or full config object).
 */
export function parseNodesEnv(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? { nodes: parsed } : parsed;
  }

  const entries = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const nodes = [];
  const usedIds = new Set();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    let explicitId = null;
    let spec = entry;
    const eq = entry.indexOf('=');
    if (eq > 0) {
      explicitId = entry.slice(0, eq).trim();
      spec = entry.slice(eq + 1).trim();
    }
    if (spec === 'local') {
      nodes.push({ id: explicitId || 'local', transport: 'local', enabled: true });
      continue;
    }

    let user = null;
    let hostPort = spec;
    const at = spec.lastIndexOf('@');
    if (at > 0) {
      user = spec.slice(0, at);
      hostPort = spec.slice(at + 1);
    }

    let host = hostPort;
    let port = null;
    if (hostPort.startsWith('[')) {
      const close = hostPort.indexOf(']');
      if (close > 0) {
        host = hostPort.slice(1, close);
        const rest = hostPort.slice(close + 1);
        if (rest.startsWith(':')) port = Number(rest.slice(1));
      }
    } else {
      const colon = hostPort.lastIndexOf(':');
      if (colon > 0 && hostPort.indexOf(':') === colon) {
        host = hostPort.slice(0, colon);
        port = Number(hostPort.slice(colon + 1));
      }
    }

    let id = explicitId || sanitizeNodeIdFromHost(host, i);
    if (usedIds.has(id)) {
      id = `${id.slice(0, 28)}-${i + 1}`;
    }
    usedIds.add(id);
    nodes.push({ id, transport: 'ssh', host, user, port, enabled: true });
  }
  return { nodes };
}

/**
 * Load raw nodes configuration from explicit object, explicit file path, env vars, or <dataDir>/nodes.json.
 */
export function loadNodesConfig({ nodesConfig = null, nodesFile = null, dataDir = null } = {}) {
  if (nodesConfig && typeof nodesConfig === 'object') {
    return Array.isArray(nodesConfig) ? { nodes: nodesConfig } : nodesConfig;
  }

  const explicitFile = nodesFile || process.env.PI_SWARM_NODES_FILE || null;
  if (explicitFile) {
    const abs = resolve(explicitFile);
    if (!existsSync(abs)) {
      throw new Error(`Nodes configuration file not found: ${abs}`);
    }
    const parsed = JSON.parse(readFileSync(abs, 'utf8'));
    return Array.isArray(parsed) ? { nodes: parsed } : parsed;
  }

  if (process.env.PI_SWARM_NODES && process.env.PI_SWARM_NODES.trim()) {
    return parseNodesEnv(process.env.PI_SWARM_NODES);
  }

  if (dataDir) {
    const defaultPath = join(dataDir, 'nodes.json');
    if (existsSync(defaultPath)) {
      const parsed = JSON.parse(readFileSync(defaultPath, 'utf8'));
      return Array.isArray(parsed) ? { nodes: parsed } : parsed;
    }
  }

  return null;
}

export class NodeRegistry {
  constructor({
    dataDir,
    nodesConfig = null,
    nodesFile = null,
    piBinary = resolvePiBinary(),
    defaultMaxWorkers = 128,
  } = {}) {
    this.dataDir = dataDir;
    this.piBinary = piBinary;
    this.defaultMaxWorkers = defaultMaxWorkers;

    const raw = loadNodesConfig({ nodesConfig, nodesFile, dataDir });
    const policy = String(raw?.policy || process.env.PI_SWARM_NODE_POLICY || 'least_loaded')
      .trim()
      .toLowerCase();
    if (!SCHEDULING_POLICIES.includes(policy)) {
      throw new Error(`Invalid scheduling policy "${policy}". Use: ${SCHEDULING_POLICIES.join(', ')}.`);
    }
    this.policy = policy;

    const syncDirty = String(raw?.sync_dirty || process.env.PI_SWARM_SYNC_DIRTY || 'snapshot')
      .trim()
      .toLowerCase();
    if (!SYNC_DIRTY_MODES.includes(syncDirty)) {
      throw new Error(`Invalid sync_dirty mode "${syncDirty}". Use: ${SYNC_DIRTY_MODES.join(', ')}.`);
    }
    this.syncDirty = syncDirty;

    const rawIpc = raw?.ipc && typeof raw.ipc === 'object' ? raw.ipc : {};
    const ipcMode = String(rawIpc.mode || process.env.PI_SWARM_IPC_MODE || 'tunnel')
      .trim()
      .toLowerCase();
    if (!IPC_MODES.includes(ipcMode)) {
      throw new Error(`Invalid ipc.mode "${ipcMode}". Use: ${IPC_MODES.join(', ')}.`);
    }
    const ipcPortRaw = rawIpc.port ?? process.env.PI_SWARM_IPC_PORT ?? 0;
    const ipcPort = Number.isInteger(Number(ipcPortRaw)) && Number(ipcPortRaw) >= 0 ? Number(ipcPortRaw) : 0;
    this.ipcConfig = {
      mode: ipcMode,
      host: String(rawIpc.host || process.env.PI_SWARM_IPC_HOST || (ipcMode === 'tcp' ? '0.0.0.0' : '127.0.0.1')).trim(),
      port: ipcPort,
      advertise_host: rawIpc.advertise_host || process.env.PI_SWARM_IPC_ADVERTISE_HOST || null,
    };

    /** @type {Map<string, LocalNodeDriver | SshNodeDriver>} */
    this.drivers = new Map();
    this.order = [];
    this.rrCursor = 0;

    const rawNodes = Array.isArray(raw?.nodes) ? raw.nodes : [];
    const hasExplicitLocal = rawNodes.some((n) => String(n?.id || '').trim().toLowerCase() === 'local' || n?.transport === 'local');
    const hasRemoteNodes = rawNodes.some((n) => (n?.transport || (n?.host || n?.endpoints ? 'ssh' : 'local')) === 'ssh');

    // When remote nodes are configured, local Mac defaults to disabled (include_local = false)
    // unless explicitly enabled via include_local: true or an explicit local node entry.
    const includeLocal =
      raw?.include_local !== undefined
        ? Boolean(raw.include_local)
        : process.env.PI_SWARM_INCLUDE_LOCAL !== undefined
          ? ['1', 'true', 'yes'].includes(String(process.env.PI_SWARM_INCLUDE_LOCAL).trim().toLowerCase())
          : !hasRemoteNodes;

    if (!hasExplicitLocal) {
      const localMax = includeLocal
        ? validatePositiveInt(raw?.local_max_workers, hasRemoteNodes ? 2 : defaultMaxWorkers, 'local_max_workers')
        : 0;
      this.#registerDriver(
        new LocalNodeDriver(
          {
            id: 'local',
            transport: 'local',
            enabled: includeLocal && localMax > 0,
            max_workers: localMax,
            pi_bin: this.piBinary,
            tags: ['local'],
            env: {},
          },
          { piBinary: this.piBinary },
        ),
      );
    }

    for (const item of rawNodes) {
      if (!item || typeof item !== 'object') {
        throw new Error('Every entry in nodes[] must be an object.');
      }
      const transport = String(item.transport || (item.host || item.endpoints ? 'ssh' : 'local'))
        .trim()
        .toLowerCase();
      if (transport !== 'local' && transport !== 'ssh') {
        throw new Error(`Unsupported node transport "${transport}". Use "local" or "ssh".`);
      }
      const fallbackHostForId =
        item.host ||
        (Array.isArray(item.endpoints) && item.endpoints.length > 0
          ? typeof item.endpoints[0] === 'string'
            ? item.endpoints[0]
            : item.endpoints[0]?.host
          : null);
      const id = validateNodeId(item.id || (transport === 'local' ? 'local' : fallbackHostForId));
      if (this.drivers.has(id)) {
        throw new Error(`Duplicate node id "${id}" in nodes configuration.`);
      }

      if (transport === 'local') {
        const enabled = item.enabled !== false;
        const maxWorkers = validatePositiveInt(item.max_workers, defaultMaxWorkers, `max_workers for "${id}"`);
        this.#registerDriver(
          new LocalNodeDriver(
            {
              id,
              transport: 'local',
              enabled: enabled && maxWorkers > 0,
              max_workers: maxWorkers,
              pi_bin: typeof item.pi_bin === 'string' && item.pi_bin.trim() ? item.pi_bin.trim() : this.piBinary,
              tags: normalizeTags(item.tags || ['local']),
              env: normalizeEnvMap(item.env, id),
            },
            { piBinary: this.piBinary },
          ),
        );
      } else {
        const defaultUser = validateUser(item.user, id);
        const defaultPort = validatePort(item.port, id);
        const sshOptions = Array.isArray(item.ssh_options)
          ? item.ssh_options.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
          : [];
        const rawEndpoints = Array.isArray(item.endpoints) && item.endpoints.length > 0 ? item.endpoints : null;
        const endpoints = rawEndpoints
          ? rawEndpoints.map((ep, idx) =>
              parseEndpointSpec(ep, {
                nodeId: id,
                defaultUser,
                defaultPort,
                defaultOptions: sshOptions,
                isLast: idx === rawEndpoints.length - 1,
              }),
            )
          : [
              parseEndpointSpec(
                { host: item.host, user: defaultUser, port: defaultPort, ssh_options: sshOptions, connect_timeout: item.connect_timeout },
                { nodeId: id, defaultUser, defaultPort, defaultOptions: sshOptions, isLast: true },
              ),
            ];
        const primary = endpoints[0];
        const enabled = item.enabled !== false;
        const maxWorkers = validatePositiveInt(item.max_workers, 8, `max_workers for "${id}"`);
        const nodeIpcMode = item.ipc_mode ? String(item.ipc_mode).trim().toLowerCase() : null;
        if (nodeIpcMode && !IPC_MODES.includes(nodeIpcMode)) {
          throw new Error(`Invalid ipc_mode "${nodeIpcMode}" on node "${id}". Use: ${IPC_MODES.join(', ')}.`);
        }
        const nodeSyncDirty = item.sync_dirty ? String(item.sync_dirty).trim().toLowerCase() : null;
        if (nodeSyncDirty && !SYNC_DIRTY_MODES.includes(nodeSyncDirty)) {
          throw new Error(`Invalid sync_dirty "${nodeSyncDirty}" on node "${id}". Use: ${SYNC_DIRTY_MODES.join(', ')}.`);
        }
        this.#registerDriver(
          new SshNodeDriver(
            {
              id,
              transport: 'ssh',
              host: primary.host,
              user: primary.user,
              port: primary.port,
              endpoints,
              ssh_bin: typeof item.ssh_bin === 'string' && item.ssh_bin.trim() ? item.ssh_bin.trim() : 'ssh',
              ssh_options: sshOptions,
              reverse_forwards: normalizeReverseForwards(item.reverse_forwards, id),
              enabled: enabled && maxWorkers > 0,
              max_workers: maxWorkers,
              pi_bin: typeof item.pi_bin === 'string' && item.pi_bin.trim() ? item.pi_bin.trim() : 'pi',
              data_dir: typeof item.data_dir === 'string' && item.data_dir.trim() ? item.data_dir.trim() : '~/.pi-swarm-remote',
              extension_path:
                typeof item.extension_path === 'string' && item.extension_path.trim() ? item.extension_path.trim() : null,
              path_prefix: typeof item.path_prefix === 'string' && item.path_prefix.trim() ? item.path_prefix.trim() : null,
              setup_cmd: typeof item.setup_cmd === 'string' && item.setup_cmd.trim() ? item.setup_cmd.trim() : null,
              repo_map: normalizeRepoMap(item.repo_map),
              env: normalizeEnvMap(item.env, id),
              tags: normalizeTags(item.tags),
              ipc_mode: nodeIpcMode,
              sync_dirty: nodeSyncDirty,
            },
            {
              hubDataDir: this.dataDir,
              ipcConfig: this.ipcConfig,
              defaultSyncDirty: this.syncDirty,
            },
          ),
        );
      }
    }

    this.hasRemoteNodes = [...this.drivers.values()].some((d) => d.transport === 'ssh');
  }

  #registerDriver(driver) {
    this.drivers.set(driver.id, driver);
    this.order.push(driver.id);
  }

  getDriver(nodeId) {
    if (!nodeId) return this.drivers.get('local') || this.drivers.values().next().value || null;
    const normalized = String(nodeId).trim().toLowerCase();
    return this.drivers.get(normalized) || null;
  }

  isMultiNode() {
    return this.hasRemoteNodes || this.drivers.size > 1;
  }

  /**
   * Probe all registered nodes in parallel and return cluster status records.
   */
  async probeAll({ force = false, activeCounts = new Map() } = {}) {
    const ids = [...this.order];
    const results = await Promise.all(
      ids.map(async (id) => {
        const driver = this.drivers.get(id);
        const health = await driver.probe({ force });
        return {
          ...health,
          active_workers: activeCounts.get(id) || 0,
        };
      }),
    );
    return results;
  }

  /**
   * Synchronous snapshot of nodes using cached telemetry (used by panel snapshot & status).
   */
  getNodesSummary({ activeCounts = new Map() } = {}) {
    return this.order.map((id) => {
      const driver = this.drivers.get(id);
      const cached = driver.lastHealth;
      const enabled = driver.config.enabled !== false && driver.config.max_workers > 0;
      const base = cached || {
        id: driver.id,
        transport: driver.transport,
        host: driver.transport === 'ssh' ? driver.config.host : 'localhost',
        enabled,
        max_workers: driver.config.max_workers,
        tags: [...(driver.config.tags || [])],
        status: enabled ? (driver.transport === 'local' ? 'online' : 'unknown') : 'disabled',
        mem_total_mb: null,
        mem_available_mb: null,
        load_1m: null,
        latency_ms: null,
        pi_available: driver.transport === 'local' ? true : null,
        error: null,
        checked_at: null,
      };
      return {
        ...base,
        active_workers: activeCounts.get(id) || 0,
      };
    });
  }

  #driverEligible(driver, activeCounts, healthById) {
    if (!driver) return false;
    if (driver.config.enabled === false || driver.config.max_workers <= 0) return false;
    const active = activeCounts.get(driver.id) || 0;
    if (active >= driver.config.max_workers) return false;
    const health = healthById.get(driver.id) || driver.lastHealth;
    if (health && health.status === 'offline') return false;
    return true;
  }

  /**
   * Pick a target node driver according to explicit pin, tag, parent/fork locality, and cluster policy.
   */
  async selectNode({
    requestedNode = null,
    parentNodeId = null,
    workspace = 'inherit',
    forkNodeId = null,
    activeCounts = new Map(),
    probeBeforeSelect = false,
  } = {}) {
    const healthById = new Map();
    if (probeBeforeSelect && this.hasRemoteNodes) {
      const probed = await this.probeAll({ force: false, activeCounts });
      for (const h of probed) healthById.set(h.id, h);
    } else {
      for (const [id, d] of this.drivers.entries()) {
        if (d.lastHealth) healthById.set(id, d.lastHealth);
      }
    }

    const req = typeof requestedNode === 'string' ? requestedNode.trim().toLowerCase() : '';

    // 1. Explicit node pin or @tag / tag:<name> selector.
    if (req && req !== 'auto') {
      if (req.startsWith('@') || req.startsWith('tag:')) {
        const tag = req.startsWith('@') ? req.slice(1) : req.slice(4);
        const matched = this.order
          .map((id) => this.drivers.get(id))
          .filter((d) => Array.isArray(d.config.tags) && d.config.tags.includes(tag));
        if (matched.length === 0) {
          throw new Error(`No configured node matches tag "${tag}".`);
        }
        const eligible = matched.filter((d) => this.#driverEligible(d, activeCounts, healthById));
        if (eligible.length === 0) {
          throw this.#formatNoCapacityError(`matching tag "${tag}"`, matched, activeCounts, healthById);
        }
        return this.#pickByPolicy(eligible, activeCounts, healthById);
      }

      const exact = this.drivers.get(req);
      if (!exact) {
        throw new Error(`Unknown node "${requestedNode}". Configured nodes: ${this.order.join(', ')}.`);
      }
      if (exact.config.enabled === false || exact.config.max_workers <= 0) {
        throw new Error(`Node "${exact.id}" is disabled (enabled=false or max_workers=0).`);
      }
      const active = activeCounts.get(exact.id) || 0;
      if (active >= exact.config.max_workers) {
        throw new Error(`Node "${exact.id}" is at capacity (${active}/${exact.config.max_workers} active workers).`);
      }
      const health = healthById.get(exact.id) || exact.lastHealth;
      if (health && health.status === 'offline') {
        throw new Error(`Node "${exact.id}" is offline${health.error ? `: ${health.error}` : ''}.`);
      }
      return exact;
    }

    // 2. Nested helper inheriting its parent worker's working directory must run on parent's node.
    if (parentNodeId && workspace === 'inherit') {
      const parentDriver = this.drivers.get(parentNodeId);
      if (parentDriver) {
        if (this.#driverEligible(parentDriver, activeCounts, healthById)) {
          return parentDriver;
        }
        const active = activeCounts.get(parentNodeId) || 0;
        throw new Error(
          `Helper with workspace="inherit" must run on parent node "${parentNodeId}", but that node is unavailable or at capacity (${active}/${parentDriver.config.max_workers}). Pass workspace="share" or an explicit "node" to schedule elsewhere.`,
        );
      }
    }

    // 3. Session fork locality preference: keep forked worker on source node when available.
    if (forkNodeId) {
      const forkDriver = this.drivers.get(forkNodeId);
      if (this.#driverEligible(forkDriver, activeCounts, healthById)) {
        return forkDriver;
      }
    }

    // 4. Policy-based selection across all eligible nodes.
    const allDrivers = this.order.map((id) => this.drivers.get(id));
    const eligible = allDrivers.filter((d) => this.#driverEligible(d, activeCounts, healthById));
    if (eligible.length === 0) {
      throw this.#formatNoCapacityError('', allDrivers, activeCounts, healthById);
    }
    return this.#pickByPolicy(eligible, activeCounts, healthById);
  }

  #pickByPolicy(eligible, activeCounts, healthById) {
    if (eligible.length === 1) return eligible[0];

    if (this.policy === 'round_robin') {
      for (let offset = 0; offset < this.order.length; offset++) {
        const idx = (this.rrCursor + offset) % this.order.length;
        const candidateId = this.order[idx];
        const found = eligible.find((d) => d.id === candidateId);
        if (found) {
          this.rrCursor = (idx + 1) % this.order.length;
          return found;
        }
      }
      return eligible[0];
    }

    if (this.policy === 'most_memory') {
      const sorted = [...eligible].sort((a, b) => {
        const ha = healthById.get(a.id) || a.lastHealth;
        const hb = healthById.get(b.id) || b.lastHealth;
        const memA = Number.isFinite(ha?.mem_available_mb) ? ha.mem_available_mb : -1;
        const memB = Number.isFinite(hb?.mem_available_mb) ? hb.mem_available_mb : -1;
        if (memB !== memA) return memB - memA;
        const ratioA = (activeCounts.get(a.id) || 0) / Math.max(1, a.config.max_workers);
        const ratioB = (activeCounts.get(b.id) || 0) / Math.max(1, b.config.max_workers);
        return ratioA - ratioB;
      });
      return sorted[0];
    }

    // Default: least_loaded (lowest active/max ratio, tie-break by highest available RAM, then round-robin).
    const sorted = [...eligible].sort((a, b) => {
      const activeA = activeCounts.get(a.id) || 0;
      const activeB = activeCounts.get(b.id) || 0;
      const ratioA = activeA / Math.max(1, a.config.max_workers);
      const ratioB = activeB / Math.max(1, b.config.max_workers);
      if (Math.abs(ratioA - ratioB) > 1e-9) return ratioA - ratioB;

      const ha = healthById.get(a.id) || a.lastHealth;
      const hb = healthById.get(b.id) || b.lastHealth;
      const memA = Number.isFinite(ha?.mem_available_mb) ? ha.mem_available_mb : -1;
      const memB = Number.isFinite(hb?.mem_available_mb) ? hb.mem_available_mb : -1;
      if (memB !== memA) return memB - memA;

      if (activeA !== activeB) return activeA - activeB;
      const posA = (this.order.indexOf(a.id) - this.rrCursor + this.order.length) % this.order.length;
      const posB = (this.order.indexOf(b.id) - this.rrCursor + this.order.length) % this.order.length;
      return posA - posB;
    });

    const chosen = sorted[0];
    const chosenIdx = this.order.indexOf(chosen.id);
    if (chosenIdx >= 0) {
      this.rrCursor = (chosenIdx + 1) % this.order.length;
    }
    return chosen;
  }

  #formatNoCapacityError(scope, candidates, activeCounts, healthById) {
    const details = candidates
      .map((d) => {
        const active = activeCounts.get(d.id) || 0;
        const health = healthById.get(d.id) || d.lastHealth;
        const st = d.config.enabled === false || d.config.max_workers <= 0 ? 'disabled' : health?.status || 'unknown';
        return `${d.id} (${st}, ${active}/${d.config.max_workers})`;
      })
      .join(', ');
    const prefix = scope ? `No available node ${scope}` : 'No available node in cluster';
    return new Error(`${prefix}: ${details || 'none configured'}.`);
  }

  async close() {
    await Promise.allSettled([...this.drivers.values()].map((d) => d.close()));
  }
}
