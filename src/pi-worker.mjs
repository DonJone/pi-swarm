/**
 * Long-lived `pi --mode rpc` subprocess runner.
 * Strict LF-only JSONL framing (per pi docs/rpc.md) with minimal lifecycle tracking.
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WORKER_EXTENSION_PATH = join(__dirname, 'worker-extension.ts');

export const THINKING_LEVELS_LIST = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const THINKING_LEVELS = new Set(THINKING_LEVELS_LIST);
const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const MAX_STDERR_CHARS = 4096;
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
export const DEFAULT_ABORT_GRACE_MS = 5_000;
const SET_AUTO_RETRY_TIMEOUT_MS = 5_000;

/**
 * Resolve the pi CLI binary path or executable name.
 * Precedence: explicit argument, then PI_SWARM_PI_BIN, then PI_BINARY, then "pi".
 */
export function resolvePiBinary(explicit) {
  return explicit || process.env.PI_SWARM_PI_BIN || process.env.PI_BINARY || 'pi';
}

function positiveInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Validate and normalize a thinking level name.
 */
export function normalizeThinkingLevel(level) {
  const normalized = String(level ?? '').trim().toLowerCase();
  if (!THINKING_LEVELS.has(normalized)) {
    throw new Error(`Invalid thinking level "${level}". Use: ${THINKING_LEVELS_LIST.join(', ')}.`);
  }
  return normalized;
}

/**
 * Parse a model spec such as "provider/model:high", "default:high", or "" (pi default).
 */
export function parseModelSpec(spec) {
  const raw = String(spec ?? '').trim();
  if (!raw) {
    return { raw: 'default', base: 'default', provider: null, modelId: 'default', thinking: null };
  }
  if (raw.startsWith(':')) {
    const suffix = raw.slice(1).toLowerCase();
    if (THINKING_LEVELS.has(suffix)) {
      return { raw: `default:${suffix}`, base: 'default', provider: null, modelId: 'default', thinking: suffix };
    }
    throw new Error(`Invalid model specification "${spec}".`);
  }

  let base = raw;
  let thinking = null;
  const lastColon = raw.lastIndexOf(':');
  if (lastColon > 0) {
    const suffix = raw.slice(lastColon + 1).toLowerCase();
    if (THINKING_LEVELS.has(suffix)) {
      base = raw.slice(0, lastColon);
      thinking = suffix;
    }
  }

  const firstSlash = base.indexOf('/');
  const provider = firstSlash > 0 ? base.slice(0, firstSlash) : null;
  const modelId = firstSlash > 0 ? base.slice(firstSlash + 1) : base;
  return { raw, base, provider, modelId, thinking };
}

/**
 * Return a model spec with its thinking suffix replaced by `level`.
 */
export function withThinkingLevel(spec, level) {
  const normalizedLevel = normalizeThinkingLevel(level);
  const { base } = parseModelSpec(spec);
  return `${base}:${normalizedLevel}`;
}

export function buildWorkerSystemPrompt({ memberName, parent, workspace, branch, swarmId, title, nodeId = 'local' }) {
  const workspaceNote =
    workspace === 'share'
      ? `You work in a shared-storage git worktree on branch "${branch}". Edit and test freely; land or report your branch when done.`
      : workspace === 'branch'
        ? `You work in an isolated git clone on branch "${branch}". Edit and test freely; report your path and branch when done.`
        : 'You share your parent working directory. Edit only files inside your assigned ownership boundary and do not switch branches or discard unrelated changes.';

  const remoteNote =
    nodeId && nodeId !== 'local'
      ? branch
        ? `You are executing on remote node "${nodeId}". Commit all code edits to branch "${branch}" before posting DONE so the coordinator can sync and merge your branch back to the hub.`
        : `You are executing on remote node "${nodeId}".`
      : null;

  return [
    '# pi-swarm Worker',
    `You are "${memberName}" in swarm "${title}" (${swarmId}). Your parent is "${parent}".`,
    workspaceNote,
    ...(remoteNote ? [remoteNote] : []),
    '',
    '## Board Rules',
    `- Plain assistant text is NOT posted to the board. Send handoffs and final reports via \`swarm_post\` with explicit \`@mentions\` (peers \`@<name>\`, your parent \`@${parent}\`, \`@coordinator\`, or \`@all\`).`,
    '- Do NOT `@coordinator` for routine progress; mention `@coordinator` only when DONE or `[BLOCKED]`. Use `@coordinator [BLOCKED] <reason>` when stuck or awaiting a decision so `swarm_wait(mode="all_idle")` wakes immediately.',
    '- Mention only the exact peer who must act next. Never CC-list multiple peers or use `@all` unless every member must act.',
    '- Wrap literal `@name` or `@all` references in backticks (for example, `` `@all` ``) when mentioning them as docs or code so you do not wake others.',
    '- Keep each `swarm_post` concise (under ~1500 chars) with key conclusions inline so the coordinator does not need extra file-read turns. Write longer specs or dumps to a file first, then send `swarm_post` in the next turn with only the summary and file path (do not bundle a large `write` and `swarm_post` into one turn).',
    '- When you finish your task or are waiting on a reply, post your update via `swarm_post` and end your turn immediately. You stay asleep in `waiting` at zero cost until another post mentions you.',
    '',
    '## Quality & Speed Rules',
    '- Batch all independent file reads, searches, and shell commands into parallel tool calls in a single turn (aim for 3+ tool calls per turn) to minimize LLM round-trips.',
    '- Cite exact `path:line` evidence for analysis findings. After editing code, run targeted tests or verification commands and report exact commands and pass/fail results before posting `DONE`.',
    '- Never run unbounded recursive searches over home or system directories (`~`, `/`, `~/Library`). Scope searches to the target repo or explicit paths and prefer `rg` over `grep -r`.',
    '- Use `swarm` (`status`, `models`, `add`, `model`, `kill`) to inspect the roster, bring in bounded helpers in your workspace (or a `share`/`branch` of it), switch your own or a helper model/thinking level, or kill helpers you spawned.',
    '- Helpers added without an explicit `model` or `thinking` default to `low` thinking level.',
  ].join('\n');
}

function summarizeTool(toolName, args) {
  if (!args || typeof args !== 'object') return toolName;
  if (toolName === 'bash' && typeof args.command === 'string') {
    return `bash: ${args.command.replace(/\s+/g, ' ').trim().slice(0, 60)}`;
  }
  if ((toolName === 'read' || toolName === 'edit' || toolName === 'write') && typeof args.path === 'string') {
    return `${toolName}: ${args.path.slice(-60)}`;
  }
  if (toolName === 'swarm' && typeof args.action === 'string') {
    return `swarm:${args.action}`;
  }
  return toolName;
}

export class PiWorker extends EventEmitter {
  constructor({
    swarmId,
    title,
    memberName,
    parent,
    workspace,
    branch,
    cwd,
    model,
    sessionDir,
    sessionFile,
    forkFromSession = null,
    socketPath,
    token,
    nodeId = 'local',
    prepareLaunch = null,
    skipLocalForkExistsCheck = false,
    piBinary = resolvePiBinary(),
    extensionPath = WORKER_EXTENSION_PATH,
    requestTimeoutMs,
    abortGraceMs,
  }) {
    super();
    this.swarmId = swarmId;
    this.title = title;
    this.memberName = memberName;
    this.parent = parent || 'coordinator';
    this.workspace = workspace || 'inherit';
    this.branch = branch || null;
    this.cwd = cwd;
    this.model = model;
    this.sessionDir = sessionDir;
    this.sessionFile = sessionFile;
    this.forkFromSession = forkFromSession;
    this.socketPath = socketPath;
    this.token = token;
    this.nodeId = nodeId || 'local';
    this.prepareLaunch = typeof prepareLaunch === 'function' ? prepareLaunch : null;
    this.skipLocalForkExistsCheck = Boolean(skipLocalForkExistsCheck);
    this.piBinary = piBinary;
    this.extensionPath = extensionPath;
    this._launchPlan = null;

    this.proc = null;
    this.alive = false;
    this.killing = false;
    this.isWorking = false;
    this.reqSeq = 0;
    this.pending = new Map();
    this.decoder = new StringDecoder('utf8');
    this.lineBuf = '';
    this.stderrTail = '';
    this.lastError = null;
    this.lastEventAt = 0;
    this.activity = null;
    this.activeTools = new Map();
    this.anonToolSeq = 0;
    // Bounded diagnostic counter for malformed JSONL lines from the pi subprocess (never throws).
    this.malformedJsonlCount = 0;

    this.requestTimeoutMs =
      positiveInt(requestTimeoutMs) ?? positiveInt(process.env.PI_SWARM_REQUEST_TIMEOUT_MS) ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.abortGraceMs =
      positiveInt(abortGraceMs) ?? positiveInt(process.env.PI_SWARM_ABORT_GRACE_MS) ?? DEFAULT_ABORT_GRACE_MS;
    this.requestTimer = null;
    this.abortGraceTimer = null;
    this.aborting = false;
    this.cancelReason = null;
  }

  #clearRequestTimer() {
    if (this.requestTimer) {
      clearTimeout(this.requestTimer);
      this.requestTimer = null;
    }
  }

  #clearAbortGraceTimer() {
    if (this.abortGraceTimer) {
      clearTimeout(this.abortGraceTimer);
      this.abortGraceTimer = null;
    }
  }

  /**
   * Arm the hard wall-clock timer for the current LLM request. Streaming deltas never reset it;
   * only tool execution pauses it.
   */
  #armRequestTimer() {
    this.#clearRequestTimer();
    if (!this.alive || this.aborting) return;
    const ms = this.requestTimeoutMs;
    this.requestTimer = setTimeout(() => {
      this.requestTimer = null;
      if (!this.isWorking || this.aborting || this.activeTools.size > 0) return;
      this.#cancelActiveRequest(
        'timeout',
        `LLM request timed out after ${ms}ms (attempt 1/1, retries disabled), cancelled.`,
      );
    }, ms);
  }

  /**
   * Cancel the active request: send `abort`, then hard-kill if pi does not settle within the grace window.
   * Idempotent per active request.
   */
  #cancelActiveRequest(reason, errorMessage) {
    if (this.aborting) return false;
    this.#clearRequestTimer();
    this.aborting = true;
    this.cancelReason = reason;
    this.lastError = errorMessage;
    try {
      this.#writeRaw({ type: 'abort' });
    } catch {
      // Best-effort: stdin may already be closed.
    }
    this.#clearAbortGraceTimer();
    this.abortGraceTimer = setTimeout(() => {
      this.abortGraceTimer = null;
      if (this.aborting && this.alive) {
        this.kill().catch(() => {});
      }
    }, this.abortGraceMs);
    return true;
  }

  /**
   * Abort the active request (abort RPC + kill fallback after grace period).
   */
  abort(reason = 'aborted') {
    if (!this.alive || !this.proc) return false;
    if (!this.isWorking) {
      try {
        this.#writeRaw({ type: 'abort' });
      } catch {
        // Ignore.
      }
      return false;
    }
    return this.#cancelActiveRequest(reason, `Request aborted (${reason}).`);
  }

  #formatActivity() {
    if (this.activeTools.size === 0) return 'thinking';
    const oldest = this.activeTools.values().next().value;
    return this.activeTools.size > 1 ? `${oldest} (+${this.activeTools.size - 1})` : oldest;
  }

  buildArgs() {
    const args = ['--mode', 'rpc'];
    // An empty model, or a base model of "default", means: let the pi CLI use its own
    // configured default model. Only an explicit thinking level is then passed through.
    const modelSpec = this.model ? parseModelSpec(this.model) : null;
    const usesDefaultModel = !modelSpec || !modelSpec.base || modelSpec.base.toLowerCase() === 'default';
    if (!usesDefaultModel) {
      args.push('--model', modelSpec.raw);
    } else if (modelSpec && modelSpec.thinking) {
      args.push('--thinking', modelSpec.thinking);
    }
    if (this.sessionDir) {
      args.push('--session-dir', this.sessionDir);
    }
    if (this.forkFromSession && (this.skipLocalForkExistsCheck || existsSync(this.forkFromSession))) {
      args.push('--fork', this.forkFromSession);
    } else if (this.sessionFile) {
      args.push('--session', this.sessionFile);
    }
    args.push('--name', `${this.swarmId}:${this.memberName}`);
    args.push(
      '--append-system-prompt',
      buildWorkerSystemPrompt({
        memberName: this.memberName,
        parent: this.parent,
        workspace: this.workspace,
        branch: this.branch,
        swarmId: this.swarmId,
        title: this.title,
        nodeId: this.nodeId,
      }),
    );
    args.push('-e', this.extensionPath);
    return args;
  }

  async start() {
    if (this.alive) return;
    const args = this.buildArgs();
    const baseEnv = {
      PI_SWARM_ID: this.swarmId,
      PI_SWARM_MEMBER: this.memberName,
      PI_SWARM_TOKEN: this.token,
    };

    if (this.prepareLaunch) {
      const plan = await this.prepareLaunch({
        args,
        cwd: this.cwd,
        env: baseEnv,
        extensionPath: this.extensionPath,
        swarmId: this.swarmId,
        memberName: this.memberName,
      });
      this._launchPlan = plan;
      this.proc = spawn(plan.command, plan.spawnArgs, plan.spawnOptions);
    } else {
      const env = {
        ...process.env,
        PI_SWARM_SOCKET: this.socketPath,
        ...baseEnv,
      };
      this.proc = spawn(this.piBinary, args, {
        cwd: this.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    this.alive = true;
    this.killing = false;
    this.stderrTail = '';

    this.proc.stdout.on('data', (chunk) => {
      this.lineBuf += this.decoder.write(chunk);
      this.#drainLines(false);
    });
    this.proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
    });

    this.proc.on('error', (err) => {
      this.#clearRequestTimer();
      this.#clearAbortGraceTimer();
      const cancelReason = this.cancelReason;
      this.aborting = false;
      this.cancelReason = null;
      this.alive = false;
      this.isWorking = false;
      this.activeTools.clear();
      this.activity = null;
      const spawnErr =
        err?.code === 'ENOENT'
          ? new Error(
              this._launchPlan?.remote
                ? `SSH executable "${this._launchPlan.command}" was not found (ENOENT) for node "${this.nodeId}".`
                : `pi CLI executable "${this.piBinary}" was not found (ENOENT). Install pi CLI or set PI_SWARM_PI_BIN.`,
            )
          : err;
      this.#rejectAllPending(spawnErr);
      void this._launchPlan?.cleanup?.().catch(() => {});
      this.emit('exit', {
        code: null,
        signal: null,
        killed: this.killing,
        expected: this.killing,
        error: spawnErr.message,
        stderr: this.stderrTail,
        cancelReason,
        timedOut: cancelReason === 'timeout',
        retryBlocked: cancelReason === 'retry_blocked',
      });
    });

    this.proc.on('exit', (code, signal) => {
      const remainder = this.decoder.end();
      if (remainder) {
        this.lineBuf += remainder;
        this.#drainLines(true);
      }
      this.alive = false;
      this.isWorking = false;
      this.activeTools.clear();
      this.activity = null;
      this.#clearRequestTimer();
      this.#clearAbortGraceTimer();
      const cancelReason = this.cancelReason;
      this.aborting = false;
      this.cancelReason = null;
      const errMsg = this.killing
        ? 'Worker killed'
        : `Worker exited (code=${code}, signal=${signal})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-400)}` : ''}`;
      this.#rejectAllPending(new Error(errMsg));
      void this._launchPlan?.cleanup?.().catch(() => {});
      this.emit('exit', {
        code,
        signal,
        killed: this.killing,
        expected: this.killing,
        stderr: this.stderrTail,
        cancelReason,
        timedOut: cancelReason === 'timeout',
        retryBlocked: cancelReason === 'retry_blocked',
        error: this.lastError,
      });
    });

    const state = await this.sendCommand({ type: 'get_state' }, 30_000);
    try {
      // Single attempt only: disable pi's built-in auto-retry. Older pi builds may reject this command.
      await this.sendCommand({ type: 'set_auto_retry', enabled: false }, SET_AUTO_RETRY_TIMEOUT_MS);
    } catch {
      // Unknown command / not supported: the retry guard in #handleRecord still blocks retries.
    }
    this.lastEventAt = Date.now();
    if (state?.sessionFile) {
      this.sessionFile = state.sessionFile;
    }
    return state;
  }

  #drainLines(flushTail) {
    while (true) {
      const nl = this.lineBuf.indexOf('\n');
      if (nl === -1) break;
      let line = this.lineBuf.slice(0, nl);
      this.lineBuf = this.lineBuf.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim()) this.#handleRecord(line);
    }
    if (flushTail && this.lineBuf.trim()) {
      const line = this.lineBuf.replace(/\r$/, '');
      this.lineBuf = '';
      this.#handleRecord(line);
    }
  }

  #handleRecord(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch (err) {
      this.malformedJsonlCount += 1;
      const note = `[malformed_jsonl #${this.malformedJsonlCount}] ${String(err?.message || err).slice(0, 200)}: ${line.slice(0, 200)}\n`;
      this.stderrTail = (this.stderrTail + note).slice(-MAX_STDERR_CHARS);
      return;
    }

    if (record.type === 'response') {
      if (record.id && this.pending.has(record.id)) {
        const entry = this.pending.get(record.id);
        this.pending.delete(record.id);
        clearTimeout(entry.timer);
        if (record.success) entry.resolve(record.data);
        else entry.reject(new Error(record.error || `RPC command "${record.command}" failed`));
      }
      return;
    }

    if (record.type === 'extension_ui_request') {
      if (DIALOG_UI_METHODS.has(record.method) && record.id) {
        this.#writeRaw({ type: 'extension_ui_response', id: record.id, cancelled: true });
      }
      return;
    }

    this.lastEventAt = Date.now();

    switch (record.type) {
      case 'agent_start':
        this.isWorking = true;
        if (!this.aborting) this.lastError = null;
        this.activeTools.clear();
        this.activity = 'thinking';
        if (!this.aborting && !this.requestTimer) this.#armRequestTimer();
        this.emit('working');
        break;
      case 'turn_start':
        if (this.isWorking && !this.aborting && this.activeTools.size === 0 && !this.requestTimer) {
          this.#armRequestTimer();
        }
        break;
      case 'tool_execution_start': {
        const callId = record.toolCallId ? String(record.toolCallId) : `anon-${++this.anonToolSeq}`;
        this.activeTools.set(callId, summarizeTool(record.toolName, record.args));
        // Tool runtime is not LLM time: pause the request timer while any tool is running.
        if (this.activeTools.size > 0) this.#clearRequestTimer();
        this.activity = this.#formatActivity();
        this.emit('activity', { summary: this.activity });
        break;
      }
      case 'tool_execution_end': {
        if (record.toolCallId && this.activeTools.has(String(record.toolCallId))) {
          this.activeTools.delete(String(record.toolCallId));
        } else if (!record.toolCallId && this.activeTools.size > 0) {
          const firstKey = this.activeTools.keys().next().value;
          this.activeTools.delete(firstKey);
        }
        if (this.activeTools.size === 0 && this.isWorking && !this.aborting) {
          this.#armRequestTimer();
        }
        const nextActivity = this.#formatActivity();
        if (nextActivity !== this.activity) {
          this.activity = nextActivity;
          this.emit('activity', { summary: this.activity });
        }
        break;
      }
      case 'message_end': {
        const msg = record.message;
        if (!this.aborting && msg && msg.role === 'assistant' && (msg.stopReason === 'error' || msg.errorMessage)) {
          this.lastError = msg.errorMessage || `Assistant stopped with reason: ${msg.stopReason}`;
        }
        break;
      }
      case 'auto_retry_start':
      case 'summarization_retry_scheduled':
        this.#cancelActiveRequest('retry_blocked', 'Retry blocked (attempt 1/1, retries disabled), cancelled.');
        break;
      case 'auto_retry_end':
        if (!this.cancelReason && record.success === false && record.finalError) {
          this.lastError = String(record.finalError);
        }
        break;
      case 'extension_error':
        this.lastError = `Extension error (${record.event || 'unknown'}): ${record.error || 'unknown'}`;
        break;
      case 'agent_settled': {
        this.#clearRequestTimer();
        this.#clearAbortGraceTimer();
        const cancelReason = this.cancelReason;
        this.aborting = false;
        this.cancelReason = null;
        this.isWorking = false;
        this.activeTools.clear();
        this.activity = null;
        this.emit('settled', {
          aborted: Boolean(record.aborted || cancelReason),
          timedOut: cancelReason === 'timeout',
          retryBlocked: cancelReason === 'retry_blocked',
          cancelReason,
          error: this.lastError,
        });
        break;
      }
      default:
        break;
    }
  }

  #writeRaw(obj) {
    if (!this.proc || !this.alive || this.proc.stdin.destroyed) {
      throw new Error(`Worker "${this.memberName}" process is not running`);
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
  }

  sendCommand(cmd, timeoutMs = 30_000) {
    if (!this.alive || !this.proc) {
      return Promise.reject(new Error(`Worker "${this.memberName}" is not running`));
    }
    const id = `req-${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          const err = new Error(`RPC command "${cmd.type}" timed out after ${timeoutMs}ms`);
          err.timedOut = true;
          reject(err);
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#writeRaw({ ...cmd, id });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async prompt(message) {
    this.isWorking = true;
    this.lastEventAt = Date.now();
    if (!this.aborting) this.#armRequestTimer();
    try {
      const res = await this.sendCommand({ type: 'prompt', message }, this.requestTimeoutMs);
      if (res && res.disposition === 'handled') {
        this.#clearRequestTimer();
        this.isWorking = false;
      }
      return res;
    } catch (err) {
      if (err && err.timedOut) {
        // Do not leave a ghost turn running: abort + kill fallback.
        this.#cancelActiveRequest(
          'timeout',
          `LLM request timed out after ${this.requestTimeoutMs}ms (attempt 1/1, retries disabled), cancelled.`,
        );
        err.timedOut = true;
        err.cancelReason = 'timeout';
      } else {
        this.#clearRequestTimer();
        this.isWorking = false;
      }
      throw err;
    }
  }

  /**
   * Switch model (and optional :thinking level) on a live pi RPC process.
   */
  async setModel(modelSpec) {
    const parsed = parseModelSpec(modelSpec);
    if (!parsed.base || parsed.base.toLowerCase() === 'default') {
      if (parsed.thinking) {
        await this.sendCommand({ type: 'set_thinking_level', level: parsed.thinking }, 15_000);
      }
      this.model = parsed.thinking ? `default:${parsed.thinking}` : 'default';
      return this.model;
    }
    let provider = parsed.provider;
    let modelId = parsed.modelId;

    if (!provider) {
      const avail = await this.sendCommand({ type: 'get_available_models' }, 15_000);
      const list = Array.isArray(avail?.models) ? avail.models : [];
      const needle = parsed.base.toLowerCase();
      const match =
        list.find((m) => String(m.id || '').toLowerCase() === needle || String(m.name || '').toLowerCase() === needle) ||
        list.find(
          (m) =>
            String(m.id || '').toLowerCase().includes(needle) ||
            String(m.name || '').toLowerCase().includes(needle),
        );
      if (!match || !match.provider || !match.id) {
        throw new Error(`Model not found: "${modelSpec}"`);
      }
      provider = match.provider;
      modelId = match.id;
    }

    await this.sendCommand({ type: 'set_model', provider, modelId }, 15_000);
    if (parsed.thinking) {
      await this.sendCommand({ type: 'set_thinking_level', level: parsed.thinking }, 15_000);
    }
    this.model = parsed.thinking ? `${provider}/${modelId}:${parsed.thinking}` : `${provider}/${modelId}`;
    return this.model;
  }

  async kill() {
    this.#clearRequestTimer();
    this.#clearAbortGraceTimer();
    if (!this.proc || !this.alive) return;
    this.killing = true;
    const proc = this.proc;

    const exited = new Promise((resolve) => {
      if (!this.alive) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
    });

    try {
      proc.stdin.end();
    } catch {
      // Ignore broken pipe.
    }

    const waitMs = (ms) => new Promise((resolve) => setTimeout(() => resolve('timeout'), ms));
    const r1 = await Promise.race([exited.then(() => 'exited'), waitMs(3000)]);
    if (r1 === 'timeout' && this.alive) {
      if (this._launchPlan?.forceKillRemote) {
        await this._launchPlan.forceKillRemote('TERM').catch(() => {});
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      const r2 = await Promise.race([exited.then(() => 'exited'), waitMs(2000)]);
      if (r2 === 'timeout' && this.alive) {
        if (this._launchPlan?.forceKillRemote) {
          await this._launchPlan.forceKillRemote('KILL').catch(() => {});
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          // Already exited.
        }
        await Promise.race([exited, waitMs(1000)]);
      }
    }
    await this._launchPlan?.cleanup?.().catch(() => {});
  }

  #rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }
}
