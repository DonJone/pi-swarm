/**
 * Minimal on-disk persistence for pi-swarm.
 *
 * Layout per swarm under <dataDir>/swarms/<swarmId>/:
 *   board.jsonl            - append-only feed: {"seq","agent","text","time","mentions","all"}
 *   members.json           - atomic snapshot of swarm metadata & member states
 *   sessions/<name>.jsonl  - native pi session files
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { COORDINATOR, parseMentions, validateWorkerName } from './mentions.mjs';

// Empty string means: use the pi CLI's own configured default model.
export const DEFAULT_MODEL = '';
export const DEFAULT_WORKER_THINKING = 'medium';
export const DEFAULT_HELPER_THINKING = 'low';
export const DEFAULT_COORDINATOR_MODEL = 'coordinator';

export function generateSwarmId() {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const rand = randomBytes(3).toString('hex');
  return `sw-${stamp}-${rand}`;
}

export function atomicWriteJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', 'utf8');
    const fd = openSync(tmpPath, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup only; keep the original error.
    }
    throw err;
  }
}

/**
 * Validate a member name for use in on-disk paths. Allows the reserved
 * "coordinator" name in addition to normal worker names, and rejects
 * anything that fails validateWorkerName (including path traversal attempts).
 * @param {string} name
 * @returns {string} normalized name
 */
function assertValidMemberName(name) {
  if (name === COORDINATOR) return COORDINATOR;
  const result = validateWorkerName(name);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.normalized;
}

export class SwarmStore {
  constructor(dataDir, swarmId) {
    this.dataDir = dataDir;
    this.swarmId = swarmId;
    this.dir = join(dataDir, 'swarms', swarmId);
    this.boardPath = join(this.dir, 'board.jsonl');
    this.membersPath = join(this.dir, 'members.json');
    this.sessionsDir = join(this.dir, 'sessions');
    this.workspacesDir = join(dataDir, 'workspaces', swarmId);

    this.state = null;
    this.messages = [];
  }

  ensureDirs() {
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(this.sessionsDir, { recursive: true });
  }

  sessionPathFor(memberName) {
    const name = assertValidMemberName(memberName);
    return join(this.sessionsDir, `${name}.jsonl`);
  }

  workspacePathFor(memberName) {
    const name = assertValidMemberName(memberName);
    return join(this.workspacesDir, name);
  }

  create({
    title = 'pi-swarm',
    repoRoot,
    defaultModel = DEFAULT_MODEL,
    coordinatorModel = null,
    ownerSession = null,
  }) {
    this.ensureDirs();
    const now = new Date().toISOString();
    this.state = {
      swarm_id: this.swarmId,
      title: title || 'pi-swarm',
      repo_root: repoRoot,
      default_model: defaultModel || DEFAULT_MODEL,
      owner_session: ownerSession || null,
      created_at: now,
      updated_at: now,
      members: {
        [COORDINATOR]: {
          parent: null,
          node: 'local',
          model: coordinatorModel || DEFAULT_COORDINATOR_MODEL,
          workspace: 'inherit',
          cwd: repoRoot,
          branch: null,
          session_file: null,
          status: 'waiting',
          last_read_seq: 0,
          last_nudged_seq: 0,
          activity: null,
          created_at: now,
          updated_at: now,
        },
      },
    };
    this.messages = [];
    if (!existsSync(this.boardPath)) {
      writeFileSync(this.boardPath, '', 'utf8');
    }
    this.saveMembers();
    return this.state;
  }

  load() {
    if (!existsSync(this.membersPath)) {
      throw new Error(`Swarm "${this.swarmId}" does not exist at ${this.membersPath}`);
    }
    this.ensureDirs();
    this.state = JSON.parse(readFileSync(this.membersPath, 'utf8'));
    this.messages = [];
    if (existsSync(this.boardPath)) {
      const raw = readFileSync(this.boardPath, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          this.messages.push(JSON.parse(trimmed));
        } catch {
          // Ignore trailing partial line after an abrupt crash.
        }
      }
    }
    return this.state;
  }

  get headSeq() {
    return this.messages.length > 0 ? this.messages[this.messages.length - 1].seq : 0;
  }

  _diskTailSeq() {
    if (!existsSync(this.boardPath)) return 0;
    const raw = readFileSync(this.boardPath, 'utf8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.seq === 'number') return parsed.seq;
      } catch {
        // Skip malformed trailing line and keep scanning backward.
        continue;
      }
      break;
    }
    return 0;
  }

  _reloadMessagesFromDisk() {
    this.messages = [];
    if (!existsSync(this.boardPath)) return;
    const raw = readFileSync(this.boardPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.messages.push(JSON.parse(trimmed));
      } catch {
        // Ignore trailing partial line after an abrupt crash.
      }
    }
  }

  saveMembers() {
    this.state.updated_at = new Date().toISOString();
    atomicWriteJson(this.membersPath, this.state);
  }

  addMember(name, record) {
    const normalized = assertValidMemberName(name);
    const now = new Date().toISOString();
    this.state.members[normalized] = {
      parent: COORDINATOR,
      node: 'local',
      model: this.state.default_model,
      workspace: 'inherit',
      cwd: this.state.repo_root,
      branch: null,
      remote_mirror: null,
      base_sha: null,
      session_dir: this.sessionsDir,
      session_file: this.sessionPathFor(normalized),
      status: 'stopped',
      last_read_seq: 0,
      last_nudged_seq: 0,
      activity: null,
      created_at: now,
      updated_at: now,
      ...record,
    };
    this.saveMembers();
    return this.state.members[normalized];
  }

  updateMember(name, patch) {
    const existing = this.state.members[name];
    if (!existing) return null;
    Object.assign(existing, patch, { updated_at: new Date().toISOString() });
    this.saveMembers();
    return existing;
  }

  appendPost(agent, text) {
    if (this._diskTailSeq() > this.headSeq) {
      // board.jsonl grew from another process since our last read; resync
      // in-memory state first so we never reuse a seq number.
      this._reloadMessagesFromDisk();
    }
    const seq = this.headSeq + 1;
    const knownMembers = Object.keys(this.state.members);
    const { mentions, all } = parseMentions(text, knownMembers);
    const entry = {
      seq,
      agent,
      text: String(text),
      time: new Date().toISOString(),
      mentions,
      all,
    };
    appendFileSync(this.boardPath, JSON.stringify(entry) + '\n', 'utf8');
    this.messages.push(entry);

    if (this.state.members[agent] && this.state.members[agent].last_read_seq === seq - 1) {
      this.state.members[agent].last_read_seq = seq;
      this.saveMembers();
    }
    return entry;
  }

  readPosts({ sinceSeq = 0, limit = 50 } = {}) {
    let list = this.messages.filter((m) => m.seq > sinceSeq);
    if (limit > 0 && list.length > limit) {
      list = list.slice(-limit);
    }
    return list;
  }

  markRead(memberName, seq) {
    const member = this.state.members[memberName];
    if (!member) return;
    const next = Math.max(member.last_read_seq || 0, Math.min(seq, this.headSeq));
    if (next !== member.last_read_seq) {
      member.last_read_seq = next;
      member.updated_at = new Date().toISOString();
      this.saveMembers();
    }
  }

  unreadCount(memberName) {
    const member = this.state.members[memberName];
    if (!member) return 0;
    const last = member.last_read_seq || 0;
    let count = 0;
    for (const m of this.messages) {
      if (m.seq > last && m.agent !== memberName) count++;
    }
    return count;
  }
}

export function listStoredSwarms(dataDir) {
  const root = join(dataDir, 'swarms');
  if (!existsSync(root)) return [];
  const results = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const membersPath = join(root, dirent.name, 'members.json');
    if (!existsSync(membersPath)) continue;
    try {
      const data = JSON.parse(readFileSync(membersPath, 'utf8'));
      results.push({
        swarm_id: data.swarm_id || dirent.name,
        title: data.title || dirent.name,
        repo_root: data.repo_root || null,
        owner_session: data.owner_session || null,
        updated_at: data.updated_at || data.created_at || '',
        member_count: Object.keys(data.members || {}).length,
      });
    } catch {
      // Skip malformed swarm directory.
    }
  }
  results.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  return results;
}
