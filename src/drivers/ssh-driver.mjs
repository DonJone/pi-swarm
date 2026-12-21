/**
 * SshNodeDriver: executes pi workers and Git workspaces on remote SSH hosts (Linux/POSIX).
 *
 * Key properties:
 * - Zero external dependencies (OpenSSH client + Git + Node.js built-ins).
 * - Persistent SSH ControlMaster multiplexing per node (fast worker boot, shared across git/RPC).
 * - Reverse SSH tunnel (`ssh -O forward -R 127.0.0.1:0:127.0.0.1:<hubTcpPort>`) by default so
 *   remote workers reach the Hub over loopback without opening LAN firewall ports or knowing DHCP IPs.
 * - Optional direct LAN TCP IPC mode (`ipc.mode = "tcp"`).
 * - Automatic content-hashed staging of `worker-extension.ts` to the remote node.
 * - Unidirectional Mac -> Linux Git push (with lossless dirty-tree snapshot support) and fetch back.
 * - Remote PID file tracking so `kill()` / timeout force-kill never leaks orphan remote processes.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { createSnapshotCommit, getCurrentBranch } from '../workspace.mjs';

const execFileAsync = promisify(execFile);

const HEALTH_CACHE_TTL_MS = 15_000;
const MASTER_READY_TIMEOUT_MS = 15_000;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatHostForUrl(host) {
  const h = String(host || '').trim();
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

function encodePosixPathForUrl(absPath) {
  return absPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function assertSafeSegment(value, label) {
  const str = String(value ?? '').trim();
  if (!SAFE_SEGMENT_RE.test(str) || str === '.' || str === '..') {
    throw new Error(`Invalid ${label} "${value}" for remote path.`);
  }
  return str;
}

function assertWithinRemoteWorkspaces(remotePath, remoteWorkspacesRoot, action = 'access') {
  const root = posix.normalize(String(remoteWorkspacesRoot || ''));
  const target = posix.normalize(String(remotePath || ''));
  if (!root.startsWith('/') || !target.startsWith('/')) {
    throw new Error(`Refusing to ${action} non-absolute remote workspace path "${remotePath}".`);
  }
  const rel = posix.relative(root, target);
  if (!rel || rel === '.' || rel.startsWith('..') || posix.isAbsolute(rel)) {
    throw new Error(
      `Refusing to ${action} remote workspace "${remotePath}": outside managed directory "${remoteWorkspacesRoot}".`,
    );
  }
}

function parseRemotePort(output) {
  const text = String(output || '');
  const allocated = text.match(/Allocated port\s+(\d{2,5})/i);
  if (allocated) {
    const p = Number(allocated[1]);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^\d{2,5}$/.test(line)) {
      const p = Number(line);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    }
  }
  return null;
}

function parseProbeOutput(stdout) {
  let memTotalMb = null;
  let memAvailableMb = null;
  let load1m = null;
  let piAvailable = false;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('MEM ')) {
      const parts = line.split(/\s+/);
      const t = Number(parts[1]);
      const a = Number(parts[2]);
      if (Number.isFinite(t) && t > 0) memTotalMb = Math.round(t);
      if (Number.isFinite(a) && a >= 0) memAvailableMb = Math.round(a);
    } else if (line.startsWith('LOAD ')) {
      const n = Number(line.slice(5).trim());
      if (Number.isFinite(n) && n >= 0) load1m = Number(n.toFixed(2));
    } else if (line.startsWith('PI_OK ')) {
      piAvailable = line.slice(6).trim() === '1';
    }
  }
  return { memTotalMb, memAvailableMb, load1m, piAvailable };
}

function waitMs(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export class SshNodeDriver {
  constructor(config, { hubDataDir, ipcConfig = {}, defaultSyncDirty = 'snapshot' } = {}) {
    this.id = config.id;
    this.transport = 'ssh';
    this.config = config;
    this.hubDataDir = hubDataDir || tmpdir();
    this.ipcConfig = {
      mode: config.ipc_mode || ipcConfig.mode || 'tunnel',
      host: ipcConfig.host || '127.0.0.1',
      port: Number.isInteger(ipcConfig.port) ? ipcConfig.port : 0,
      advertise_host: ipcConfig.advertise_host || null,
    };
    this.defaultSyncDirty = config.sync_dirty || defaultSyncDirty || 'snapshot';

    this.sshBin = config.ssh_bin || 'ssh';
    this.piBinary = config.pi_bin || 'pi';
    this.rawRemoteDataDir = config.data_dir || '~/.pi-swarm-remote';
    this.endpoints =
      Array.isArray(config.endpoints) && config.endpoints.length > 0
        ? config.endpoints
        : [
            {
              host: config.host,
              user: config.user || null,
              port: config.port ?? null,
              label: null,
              ssh_options: Array.isArray(config.ssh_options) ? config.ssh_options : [],
              connect_timeout: 10,
            },
          ];
    this.#activeEndpoint = this.endpoints[0];

    const hash = createHash('sha1').update(`${this.hubDataDir}:${this.id}`).digest('hex').slice(0, 8);
    this.controlDir = join(tmpdir(), `pisw-ssh-${hash}-${process.pid}`);
    this.controlPath = join(this.controlDir, 'm.sock');

    this.#masterProc = null;
    this.#masterExited = true;
    this.#masterPromise = null;
    this.#masterStderr = '';
    this.#remoteIpcUrl = null;
    this.#tunnelPromise = null;
    this.#remoteDataDirAbs = null;
    this.#remoteDataDirPromise = null;
    this.#stagedExtensions = new Map();
    this.#pushedCommits = new Map();
    this.#sharedLocks = new Map();
    this.lastHealth = null;
    this.lastProbedAt = 0;
  }

  #activeEndpoint;
  #masterProc;
  #masterExited;
  #masterPromise;
  #masterStderr;
  #remoteIpcUrl;
  #tunnelPromise;
  #remoteDataDirAbs;
  #remoteDataDirPromise;
  #stagedExtensions;
  #pushedCommits;
  #sharedLocks;

  #endpointTarget(ep = this.#activeEndpoint) {
    return ep.user ? `${ep.user}@${ep.host}` : ep.host;
  }

  #endpointLabel(ep = this.#activeEndpoint) {
    if (ep.label) return ep.label;
    return ep.port ? `${ep.host}:${ep.port}` : ep.host;
  }

  #sshCommonArgs(ep = this.#activeEndpoint) {
    const args = ['-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR'];
    if (ep.port) {
      args.push('-p', String(ep.port));
    }
    const opts = Array.isArray(ep.ssh_options) ? ep.ssh_options : this.config.ssh_options;
    if (Array.isArray(opts)) {
      for (const opt of opts) {
        if (typeof opt === 'string' && opt.trim()) {
          args.push(opt.trim());
        }
      }
    }
    return args;
  }

  #sshMuxArgs(ep = this.#activeEndpoint) {
    return ['-S', this.controlPath, '-o', 'ControlMaster=no', ...this.#sshCommonArgs(ep)];
  }

  #gitSshCommand() {
    return [this.sshBin, ...this.#sshMuxArgs()].map(shellQuote).join(' ');
  }

  #remoteGitUrl(remoteAbsPath) {
    const ep = this.#activeEndpoint;
    const userPart = ep.user ? `${encodeURIComponent(ep.user)}@` : '';
    const hostPart = formatHostForUrl(ep.host);
    const portPart = ep.port ? `:${ep.port}` : '';
    const clean = remoteAbsPath.startsWith('/') ? remoteAbsPath : `/${remoteAbsPath}`;
    return `ssh://${userPart}${hostPart}${portPart}${encodePosixPathForUrl(clean)}`;
  }

  #pathPrefixCmd() {
    const prefix = typeof this.config.path_prefix === 'string' ? this.config.path_prefix.trim() : '';
    const defaultExtras = '$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin';
    if (prefix) {
      return `PATH=${shellQuote(prefix)}:${defaultExtras}:"$PATH"; export PATH; `;
    }
    return `PATH=${defaultExtras}:"$PATH"; export PATH; `;
  }

  async #checkMaster(ep = this.#activeEndpoint) {
    try {
      await execFileAsync(
        this.sshBin,
        ['-S', this.controlPath, '-O', 'check', ...this.#sshCommonArgs(ep), this.#endpointTarget(ep)],
        {
          encoding: 'utf8',
          timeout: 4_000,
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  async #connectMasterEndpoint(ep) {
    mkdirSync(this.controlDir, { recursive: true, mode: 0o700 });
    if (existsSync(this.controlPath)) {
      try {
        unlinkSync(this.controlPath);
      } catch {
        // Ignore stale socket unlink error.
      }
    }

    const connectSec = Math.max(1, Math.min(60, ep.connect_timeout || 10));
    const readyTimeoutMs = Math.max(3_000, Math.min(MASTER_READY_TIMEOUT_MS, (connectSec + 4) * 1000));
    const target = this.#endpointTarget(ep);

    const masterArgs = [
      '-N',
      '-T',
      '-M',
      '-S',
      this.controlPath,
      '-o',
      'ControlMaster=yes',
      '-o',
      'ControlPersist=no',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      `ConnectTimeout=${connectSec}`,
      '-o',
      'ExitOnForwardFailure=yes',
      ...(Array.isArray(this.config.reverse_forwards)
        ? this.config.reverse_forwards.flatMap((spec) => ['-R', spec])
        : []),
      ...this.#sshCommonArgs(ep),
      target,
    ];

    this.#masterStderr = '';
    this.#masterExited = false;
    let spawnError = null;

    const proc = spawn(this.sshBin, masterArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.#masterProc = proc;

    proc.stderr.on('data', (chunk) => {
      this.#masterStderr = (this.#masterStderr + chunk.toString('utf8')).slice(-2048);
    });

    proc.on('error', (err) => {
      spawnError = err;
      this.#masterExited = true;
      if (this.#masterProc === proc) {
        this.#masterProc = null;
        this.#remoteIpcUrl = null;
      }
    });

    proc.on('exit', () => {
      this.#masterExited = true;
      if (this.#masterProc === proc) {
        this.#masterProc = null;
        this.#remoteIpcUrl = null;
      }
    });

    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`Failed to start SSH master for node "${this.id}" (${target}): ${spawnError.message}`);
      }
      if (this.#masterExited) {
        const detail = this.#masterStderr.trim() || 'SSH connection closed before becoming ready';
        throw new Error(`SSH master for node "${this.id}" (${target}) exited: ${detail}`);
      }
      if (await this.#checkMaster(ep)) {
        this.#activeEndpoint = ep;
        return;
      }
      await waitMs(50);
    }

    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore.
    }
    if (this.#masterProc === proc) {
      this.#masterProc = null;
      this.#masterExited = true;
    }
    const detail = this.#masterStderr.trim() || `timed out after ${readyTimeoutMs}ms`;
    throw new Error(`SSH master for node "${this.id}" (${target}) failed to connect: ${detail}`);
  }

  async ensureMaster() {
    if (this.#masterProc && !this.#masterExited) {
      return;
    }
    if (this.#masterPromise) {
      return this.#masterPromise;
    }

    this.#masterPromise = (async () => {
      const failures = [];
      for (const ep of this.endpoints) {
        try {
          await this.#connectMasterEndpoint(ep);
          return;
        } catch (err) {
          failures.push(`${this.#endpointLabel(ep)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw new Error(
        this.endpoints.length > 1
          ? `All ${this.endpoints.length} SSH endpoints failed for node "${this.id}" (${failures.join(' | ')})`
          : failures[0] || `Failed to connect SSH node "${this.id}"`,
      );
    })();

    try {
      await this.#masterPromise;
    } finally {
      this.#masterPromise = null;
    }
  }

  async ensureIpcUrl(ipcServer) {
    if (!ipcServer) {
      throw new Error('Hub IPC server is required for remote SSH workers.');
    }
    if (this.ipcConfig.mode === 'tcp') {
      const info = await ipcServer.ensureTcpServer({
        host: this.ipcConfig.host,
        port: this.ipcConfig.port,
        advertiseHost: this.ipcConfig.advertise_host,
      });
      return info.url;
    }

    if (this.#remoteIpcUrl && this.#masterProc && !this.#masterExited) {
      return this.#remoteIpcUrl;
    }
    if (this.#tunnelPromise) {
      return this.#tunnelPromise;
    }

    this.#tunnelPromise = (async () => {
      await this.ensureMaster();
      const tcpInfo = await ipcServer.ensureTcpServer({ host: '127.0.0.1', port: 0 });
      const { stdout, stderr } = await execFileAsync(
        this.sshBin,
        [
          '-S',
          this.controlPath,
          '-O',
          'forward',
          '-R',
          `127.0.0.1:0:127.0.0.1:${tcpInfo.port}`,
          ...this.#sshCommonArgs(),
          this.#endpointTarget(),
        ],
        { encoding: 'utf8', timeout: 15_000 },
      );
      const remotePort = parseRemotePort(`${stdout}\n${stderr}`);
      if (!remotePort) {
        throw new Error(
          `SSH reverse tunnel for node "${this.id}" did not report an allocated port (stdout="${stdout.trim()}", stderr="${stderr.trim()}").`,
        );
      }
      this.#remoteIpcUrl = `http://127.0.0.1:${remotePort}`;
      return this.#remoteIpcUrl;
    })();

    try {
      return await this.#tunnelPromise;
    } finally {
      this.#tunnelPromise = null;
    }
  }

  async execRemote(command, { stdin = undefined, timeoutMs = 30_000 } = {}) {
    await this.ensureMaster();
    return new Promise((resolvePromise) => {
      const proc = spawn(this.sshBin, [...this.#sshMuxArgs(), '-T', this.#endpointTarget(), command], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        resolvePromise({
          ok: false,
          code: null,
          stdout,
          stderr: `${stderr}\nRemote SSH command timed out after ${timeoutMs}ms`.trim(),
        });
      }, timeoutMs);

      proc.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ ok: false, code: null, stdout, stderr: err.message });
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ ok: code === 0, code, stdout, stderr });
      });

      if (stdin !== undefined) {
        proc.stdin.end(stdin, 'utf8');
      } else {
        proc.stdin.end();
      }
    });
  }

  async ensureRemoteDataDir() {
    if (this.#remoteDataDirAbs) return this.#remoteDataDirAbs;
    if (this.#remoteDataDirPromise) return this.#remoteDataDirPromise;

    this.#remoteDataDirPromise = (async () => {
      const cmd = [
        `d=${shellQuote(this.rawRemoteDataDir)}`,
        'case "$d" in',
        '  "~") d="$HOME" ;;',
        '  "~/"*) d="$HOME/${d#~/}" ;;',
        '  /*) ;;',
        '  *) d="$HOME/$d" ;;',
        'esac',
        'mkdir -p "$d/extensions" "$d/repos" "$d/workspaces" "$d/swarms" "$d/pids"',
        'printf "%s\\n" "$d"',
      ].join('\n');
      const res = await this.execRemote(cmd, { timeoutMs: 15_000 });
      if (!res.ok) {
        throw new Error(
          `Failed to initialize remote data_dir "${this.rawRemoteDataDir}" on node "${this.id}": ${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      const abs = res.stdout.trim().split(/\r?\n/).pop()?.trim() || '';
      if (!abs.startsWith('/')) {
        throw new Error(`Remote data_dir on node "${this.id}" did not resolve to an absolute POSIX path: "${abs}"`);
      }
      this.#remoteDataDirAbs = posix.normalize(abs);
      return this.#remoteDataDirAbs;
    })();

    try {
      return await this.#remoteDataDirPromise;
    } finally {
      this.#remoteDataDirPromise = null;
    }
  }

  async #expandRemotePath(rawPath) {
    const cmd = [
      `p=${shellQuote(rawPath)}`,
      'case "$p" in',
      '  "~") p="$HOME" ;;',
      '  "~/"*) p="$HOME/${p#~/}" ;;',
      'esac',
      'printf "%s\\n" "$p"',
    ].join('\n');
    const res = await this.execRemote(cmd, { timeoutMs: 10_000 });
    if (!res.ok) {
      throw new Error(`Failed to resolve remote path "${rawPath}" on node "${this.id}": ${res.stderr.trim()}`);
    }
    return posix.normalize(res.stdout.trim().split(/\r?\n/).pop()?.trim() || rawPath);
  }

  async ensureRemoteExtension(localExtensionPath) {
    if (this.config.extension_path) {
      return this.#expandRemotePath(this.config.extension_path);
    }
    const content = await readFile(localExtensionPath, 'utf8');
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
    const cacheKey = `${localExtensionPath}:${hash}`;
    if (this.#stagedExtensions.has(cacheKey)) {
      return this.#stagedExtensions.get(cacheKey);
    }

    const remoteDataDir = await this.ensureRemoteDataDir();
    const remotePath = `${remoteDataDir}/extensions/worker-extension-${hash}.ts`;
    const check = await this.execRemote(`test -f ${shellQuote(remotePath)}`, { timeoutMs: 10_000 });
    if (!check.ok) {
      const tmpRemote = `${remotePath}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
      const upload = await this.execRemote(
        `cat > ${shellQuote(tmpRemote)} && mv -f ${shellQuote(tmpRemote)} ${shellQuote(remotePath)}`,
        { stdin: content, timeoutMs: 20_000 },
      );
      if (!upload.ok) {
        throw new Error(`Failed to stage worker-extension.ts to node "${this.id}": ${upload.stderr.trim() || upload.stdout.trim()}`);
      }
    }
    this.#stagedExtensions.set(cacheKey, remotePath);
    return remotePath;
  }

  async probe({ force = false } = {}) {
    const enabled = this.config.enabled !== false && this.config.max_workers > 0;
    if (!enabled) {
      this.lastHealth = {
        id: this.id,
        transport: 'ssh',
        host: this.config.host,
        user: this.config.user || null,
        port: this.config.port ?? null,
        active_endpoint: this.#endpointLabel(this.#activeEndpoint),
        endpoints_count: this.endpoints.length,
        enabled: false,
        max_workers: this.config.max_workers,
        tags: [...(this.config.tags || [])],
        status: 'disabled',
        mem_total_mb: null,
        mem_available_mb: null,
        load_1m: null,
        latency_ms: null,
        pi_available: null,
        error: null,
        checked_at: new Date().toISOString(),
      };
      return this.lastHealth;
    }

    const now = Date.now();
    if (!force && this.lastHealth && now - this.lastProbedAt < HEALTH_CACHE_TTL_MS) {
      return this.lastHealth;
    }

    const started = Date.now();
    try {
      const probeScript = [
        this.#pathPrefixCmd(),
        'if [ -r /proc/meminfo ]; then',
        '  awk \'/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} END{printf "MEM %d %d\\n", int(t/1024), int((a?a:f)/1024)}\' /proc/meminfo',
        'elif command -v sysctl >/dev/null 2>&1; then',
        '  t=$(sysctl -n hw.memsize 2>/dev/null || echo 0)',
        '  printf "MEM %d %d\\n" "$((t/1048576))" "$((t/1048576))"',
        'else',
        '  echo "MEM 0 0"',
        'fi',
        'if [ -r /proc/loadavg ]; then',
        '  awk \'{printf "LOAD %s\\n", $1}\' /proc/loadavg',
        'else',
        '  echo "LOAD 0"',
        'fi',
        `if command -v ${shellQuote(this.piBinary)} >/dev/null 2>&1 || [ -x ${shellQuote(this.piBinary)} ]; then`,
        '  echo "PI_OK 1"',
        'else',
        '  echo "PI_OK 0"',
        'fi',
      ].join('\n');

      const res = await this.execRemote(probeScript, { timeoutMs: 12_000 });
      const latencyMs = Math.max(0, Date.now() - started);
      if (!res.ok) {
        throw new Error(res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`);
      }
      const parsed = parseProbeOutput(res.stdout);
      this.lastProbedAt = Date.now();
      this.lastHealth = {
        id: this.id,
        transport: 'ssh',
        host: this.#activeEndpoint.host,
        user: this.#activeEndpoint.user || null,
        port: this.#activeEndpoint.port || null,
        active_endpoint: this.#endpointLabel(this.#activeEndpoint),
        endpoints_count: this.endpoints.length,
        enabled: true,
        max_workers: this.config.max_workers,
        tags: [...(this.config.tags || [])],
        status: 'online',
        mem_total_mb: parsed.memTotalMb,
        mem_available_mb: parsed.memAvailableMb,
        load_1m: parsed.load1m,
        latency_ms: latencyMs,
        pi_available: parsed.piAvailable,
        error: parsed.piAvailable ? null : `pi binary "${this.piBinary}" not found in remote PATH`,
        checked_at: new Date().toISOString(),
      };
      return this.lastHealth;
    } catch (err) {
      this.lastProbedAt = Date.now();
      this.lastHealth = {
        id: this.id,
        transport: 'ssh',
        host: this.#activeEndpoint.host,
        user: this.#activeEndpoint.user || null,
        port: this.#activeEndpoint.port || null,
        active_endpoint: this.#endpointLabel(this.#activeEndpoint),
        endpoints_count: this.endpoints.length,
        enabled: true,
        max_workers: this.config.max_workers,
        tags: [...(this.config.tags || [])],
        status: 'offline',
        mem_total_mb: null,
        mem_available_mb: null,
        load_1m: null,
        latency_ms: null,
        pi_available: false,
        error: err instanceof Error ? err.message : String(err),
        checked_at: new Date().toISOString(),
      };
      return this.lastHealth;
    }
  }

  async listModels({ all = false, search = '' } = {}) {
    const args = ['--list-models'];
    if (!all && typeof search === 'string' && search.trim()) {
      args.push(search.trim());
    }
    const cmd = `${this.#pathPrefixCmd()}${shellQuote(this.piBinary)} ${args.map(shellQuote).join(' ')}`;
    const res = await this.execRemote(cmd, { timeoutMs: 20_000 });
    if (!res.ok) {
      throw new Error(
        `Failed to list models on node "${this.id}": ${res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`}`,
      );
    }
    return res.stdout.trim();
  }

  #findRepoMapMatch(localPath) {
    const map = this.config.repo_map;
    if (!map || typeof map !== 'object') return null;
    const absTarget = resolve(localPath);
    let best = null;
    for (const [rawLocal, rawRemote] of Object.entries(map)) {
      if (typeof rawRemote !== 'string' || !rawRemote.trim()) continue;
      const absKey = resolve(rawLocal);
      const rel = relative(absKey, absTarget);
      if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('\\'))) {
        if (!best || absKey.length > best.absKey.length) {
          best = { absKey, remoteBase: rawRemote.trim(), rel: rel ? rel.split(sep).join('/') : '' };
        }
      }
    }
    return best;
  }

  async #runLocalGit(cwd, args) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_SSH_COMMAND: this.#gitSshCommand(),
        },
      });
      return { ok: true, stdout, stderr: '' };
    } catch (err) {
      return {
        ok: false,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message || err),
      };
    }
  }

  async #ensureRemoteMirrorAndPush({ gitRoot, swarmId, commitSha }) {
    const remoteDataDir = await this.ensureRemoteDataDir();
    let mirrorPath = null;
    const mappedRoot = this.#findRepoMapMatch(gitRoot);
    if (mappedRoot && mappedRoot.rel === '') {
      const expanded = await this.#expandRemotePath(mappedRoot.remoteBase);
      const checkGit = await this.execRemote(`git -C ${shellQuote(expanded)} rev-parse --git-dir >/dev/null 2>&1`, {
        timeoutMs: 10_000,
      });
      if (checkGit.ok) {
        mirrorPath = expanded;
      }
    }

    if (!mirrorPath) {
      const repoHash = createHash('sha1').update(resolve(gitRoot)).digest('hex').slice(0, 12);
      mirrorPath = `${remoteDataDir}/repos/${repoHash}.git`;
    }

    const pushRef = `refs/pi-swarm/${assertSafeSegment(swarmId, 'swarmId')}/base`;
    const pushKey = `${mirrorPath}:${pushRef}:${commitSha}`;
    if (this.#pushedCommits.has(pushKey)) {
      await this.#pushedCommits.get(pushKey);
      return { mirrorPath, pushRef };
    }

    const pushTask = (async () => {
      if (mirrorPath.endsWith('.git') && mirrorPath.startsWith(`${remoteDataDir}/repos/`)) {
        const initRes = await this.execRemote(
          `if [ ! -d ${shellQuote(mirrorPath)} ]; then git init --bare --quiet ${shellQuote(mirrorPath)}; fi`,
          { timeoutMs: 20_000 },
        );
        if (!initRes.ok) {
          throw new Error(
            `Failed to initialize bare mirror on node "${this.id}": ${initRes.stderr.trim() || initRes.stdout.trim()}`,
          );
        }
      }

      const remoteUrl = this.#remoteGitUrl(mirrorPath);
      const pushRes = await this.#runLocalGit(gitRoot, ['push', '--force', remoteUrl, `${commitSha}:${pushRef}`]);
      if (!pushRes.ok) {
        throw new Error(
          `Failed to push commit ${commitSha.slice(0, 10)} to node "${this.id}" (${mirrorPath}): ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
        );
      }
    })();

    this.#pushedCommits.set(pushKey, pushTask);
    try {
      await pushTask;
    } catch (err) {
      this.#pushedCommits.delete(pushKey);
      throw err;
    }
    return { mirrorPath, pushRef };
  }

  async #runSetupCmdIfConfigured(remoteWorkspaceRoot) {
    const setupCmd = typeof this.config.setup_cmd === 'string' ? this.config.setup_cmd.trim() : '';
    if (!setupCmd) return;
    const res = await this.execRemote(`${this.#pathPrefixCmd()}cd ${shellQuote(remoteWorkspaceRoot)} && ${setupCmd}`, {
      timeoutMs: 120_000,
    });
    if (!res.ok) {
      throw new Error(
        `Node "${this.id}" setup_cmd failed in "${remoteWorkspaceRoot}": ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
  }

  async provisionWorkspace({
    swarmId,
    workerName,
    mode = 'inherit',
    parentCwd,
    parentNodeId = null,
    branchName,
    syncDirty = null,
  }) {
    const safeSwarmId = assertSafeSegment(swarmId, 'swarmId');
    const safeWorker = assertSafeSegment(workerName, 'workerName');
    const remoteDataDir = await this.ensureRemoteDataDir();
    const swarmWorkspacesDir = `${remoteDataDir}/workspaces/${safeSwarmId}`;

    // Case 1: Nested helper whose parent already lives on THIS remote node.
    if (parentNodeId && parentNodeId === this.id) {
      if (mode === 'inherit') {
        return {
          workspace: 'inherit',
          cwd: parentCwd,
          branch: null,
          remoteMirrorPath: null,
          baseSha: null,
          dirtySnapshot: false,
        };
      }
      const targetRoot = `${swarmWorkspacesDir}/${safeWorker}`;
      assertWithinRemoteWorkspaces(targetRoot, swarmWorkspacesDir, 'create');
      const prep = await this.execRemote(
        `mkdir -p ${shellQuote(swarmWorkspacesDir)} && test ! -e ${shellQuote(targetRoot)}`,
        { timeoutMs: 10_000 },
      );
      if (!prep.ok) {
        throw new Error(`Remote workspace path already exists on node "${this.id}": ${targetRoot}`);
      }
      if (mode === 'share') {
        const res = await this.execRemote(
          `git -C ${shellQuote(parentCwd)} worktree add -b ${shellQuote(branchName)} ${shellQuote(targetRoot)} HEAD`,
          { timeoutMs: 30_000 },
        );
        if (!res.ok) {
          throw new Error(
            `Remote git worktree add failed on node "${this.id}": ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
        await this.#runSetupCmdIfConfigured(targetRoot);
        return {
          workspace: 'share',
          cwd: targetRoot,
          branch: branchName,
          remoteMirrorPath: parentCwd,
          baseSha: null,
          dirtySnapshot: false,
        };
      }
      const res = await this.execRemote(
        `git clone --local --no-hardlinks ${shellQuote(parentCwd)} ${shellQuote(targetRoot)} && git -C ${shellQuote(targetRoot)} checkout -b ${shellQuote(branchName)} HEAD`,
        { timeoutMs: 60_000 },
      );
      if (!res.ok) {
        await this.execRemote(`rm -rf ${shellQuote(targetRoot)}`, { timeoutMs: 15_000 }).catch(() => {});
        throw new Error(`Remote git clone failed on node "${this.id}": ${res.stderr.trim() || res.stdout.trim()}`);
      }
      await this.#runSetupCmdIfConfigured(targetRoot);
      return {
        workspace: 'branch',
        cwd: targetRoot,
        branch: branchName,
        remoteMirrorPath: parentCwd,
        baseSha: null,
        dirtySnapshot: false,
      };
    }

    // Case 2: Coordinator (or cross-node parent) spawning onto this remote node.
    if (mode === 'inherit') {
      const mapped = this.#findRepoMapMatch(parentCwd);
      if (mapped) {
        const expandedBase = await this.#expandRemotePath(mapped.remoteBase);
        const mappedPath = mapped.rel ? posix.join(expandedBase, mapped.rel) : expandedBase;
        const exists = await this.execRemote(`test -d ${shellQuote(mappedPath)}`, { timeoutMs: 10_000 });
        if (!exists.ok) {
          throw new Error(`Mapped directory "${mappedPath}" does not exist on remote node "${this.id}".`);
        }
        return {
          workspace: 'inherit',
          cwd: mappedPath,
          branch: null,
          remoteMirrorPath: null,
          baseSha: null,
          dirtySnapshot: false,
        };
      }
    }

    // Git sync path from local Hub repository -> remote node.
    const effectiveSyncDirty = syncDirty || this.defaultSyncDirty;
    const snap = await createSnapshotCommit(parentCwd, { swarmId: safeSwarmId, syncDirty: effectiveSyncDirty });
    if (!snap.isGitRepo) {
      throw new Error(
        `Remote node "${this.id}" cannot provision non-Git directory "${parentCwd}" without a matching "repo_map" entry.`,
      );
    }
    if (!snap.hasHead) {
      throw new Error(
        `Cannot sync "${parentCwd}" to remote node "${this.id}": repository has no committed HEAD. Create an initial commit first.`,
      );
    }

    let realParentCwd = resolve(parentCwd);
    try {
      realParentCwd = realpathSync(parentCwd);
    } catch {
      // Keep resolved path when symlink resolution fails.
    }
    let realGitRoot = resolve(snap.gitRoot);
    try {
      realGitRoot = realpathSync(snap.gitRoot);
    } catch {
      // Keep gitRoot as reported.
    }
    let relSubdir = relative(realGitRoot, realParentCwd).split(sep).join('/');
    if (!relSubdir || relSubdir === '.' || relSubdir.startsWith('..') || relSubdir.startsWith('/')) {
      relSubdir = '';
    }
    const { mirrorPath, pushRef } = await this.#ensureRemoteMirrorAndPush({
      gitRoot: snap.gitRoot,
      swarmId: safeSwarmId,
      commitSha: snap.commitSha,
    });

    if (mode === 'inherit') {
      const sharedRoot = `${swarmWorkspacesDir}/_shared`;
      assertWithinRemoteWorkspaces(sharedRoot, swarmWorkspacesDir, 'create');
      const lockKey = `${safeSwarmId}:_shared`;
      const prevLock = this.#sharedLocks.get(lockKey) || Promise.resolve();
      const nextLock = prevLock
        .catch(() => {})
        .then(async () => {
          const cmd = [
            `mkdir -p ${shellQuote(swarmWorkspacesDir)}`,
            `if [ ! -d ${shellQuote(sharedRoot)} ]; then`,
            `  git -C ${shellQuote(mirrorPath)} worktree add --detach ${shellQuote(sharedRoot)} ${shellQuote(pushRef)}`,
            'fi',
          ].join('\n');
          const res = await this.execRemote(cmd, { timeoutMs: 45_000 });
          if (!res.ok) {
            throw new Error(
              `Failed to create remote shared workspace on node "${this.id}": ${res.stderr.trim() || res.stdout.trim()}`,
            );
          }
        });
      this.#sharedLocks.set(lockKey, nextLock);
      await nextLock;

      const cwd = relSubdir ? posix.join(sharedRoot, relSubdir) : sharedRoot;
      return {
        workspace: 'inherit',
        cwd,
        branch: null,
        remoteMirrorPath: mirrorPath,
        baseSha: snap.commitSha,
        dirtySnapshot: snap.dirtySnapshot,
      };
    }

    const targetRoot = `${swarmWorkspacesDir}/${safeWorker}`;
    assertWithinRemoteWorkspaces(targetRoot, swarmWorkspacesDir, 'create');

    const existsCheck = await this.execRemote(
      `mkdir -p ${shellQuote(swarmWorkspacesDir)} && test ! -e ${shellQuote(targetRoot)}`,
      { timeoutMs: 10_000 },
    );
    if (!existsCheck.ok) {
      throw new Error(`Remote workspace path already exists on node "${this.id}": ${targetRoot}`);
    }

    if (mode === 'share') {
      const branchCheck = await this.execRemote(
        `git -C ${shellQuote(mirrorPath)} rev-parse --verify --quiet ${shellQuote(`refs/heads/${branchName}`)}`,
        { timeoutMs: 10_000 },
      );
      if (branchCheck.ok) {
        throw new Error(
          `Branch "${branchName}" already exists on remote node "${this.id}"; choose a different worker/branch name.`,
        );
      }
      const addRes = await this.execRemote(
        `git -C ${shellQuote(mirrorPath)} worktree add -b ${shellQuote(branchName)} ${shellQuote(targetRoot)} ${shellQuote(pushRef)}`,
        { timeoutMs: 45_000 },
      );
      if (!addRes.ok) {
        await this.execRemote(`rm -rf ${shellQuote(targetRoot)}`, { timeoutMs: 15_000 }).catch(() => {});
        throw new Error(
          `Remote git worktree add failed on node "${this.id}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
        );
      }
      try {
        await this.#runSetupCmdIfConfigured(targetRoot);
      } catch (err) {
        await this.execRemote(
          `git -C ${shellQuote(mirrorPath)} worktree remove --force ${shellQuote(targetRoot)} || rm -rf ${shellQuote(targetRoot)}`,
          { timeoutMs: 20_000 },
        ).catch(() => {});
        throw err;
      }
      const cwd = relSubdir ? posix.join(targetRoot, relSubdir) : targetRoot;
      return {
        workspace: 'share',
        cwd,
        branch: branchName,
        remoteMirrorPath: mirrorPath,
        baseSha: snap.commitSha,
        dirtySnapshot: snap.dirtySnapshot,
      };
    }

    // mode === 'branch': isolated clone on the remote node checked out from the pushed ref.
    const cloneCmd = [
      `git clone --no-checkout --no-hardlinks ${shellQuote(mirrorPath)} ${shellQuote(targetRoot)}`,
      `git -C ${shellQuote(targetRoot)} fetch --quiet ${shellQuote(mirrorPath)} ${shellQuote(`${pushRef}:refs/heads/${branchName}`)}`,
      `git -C ${shellQuote(targetRoot)} checkout --quiet ${shellQuote(branchName)}`,
    ].join(' && ');
    const cloneRes = await this.execRemote(cloneCmd, { timeoutMs: 60_000 });
    if (!cloneRes.ok) {
      await this.execRemote(`rm -rf ${shellQuote(targetRoot)}`, { timeoutMs: 15_000 }).catch(() => {});
      throw new Error(`Remote git clone failed on node "${this.id}": ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`);
    }
    try {
      await this.#runSetupCmdIfConfigured(targetRoot);
    } catch (err) {
      await this.execRemote(`rm -rf ${shellQuote(targetRoot)}`, { timeoutMs: 20_000 }).catch(() => {});
      throw err;
    }
    const cwd = relSubdir ? posix.join(targetRoot, relSubdir) : targetRoot;
    return {
      workspace: 'branch',
      cwd,
      branch: branchName,
      remoteMirrorPath: mirrorPath,
      baseSha: snap.commitSha,
      dirtySnapshot: snap.dirtySnapshot,
    };
  }

  async removeWorkspace({ swarmId, workerName, workspace, cwd, branch, remoteMirrorPath }) {
    if (workspace === 'inherit' || !cwd) {
      return { removed: false };
    }
    const safeSwarmId = assertSafeSegment(swarmId, 'swarmId');
    const safeWorker = assertSafeSegment(workerName, 'workerName');
    const remoteDataDir = await this.ensureRemoteDataDir();
    const swarmWorkspacesDir = `${remoteDataDir}/workspaces/${safeSwarmId}`;
    const targetRoot = `${swarmWorkspacesDir}/${safeWorker}`;
    assertWithinRemoteWorkspaces(targetRoot, swarmWorkspacesDir, 'remove');

    if (workspace === 'branch') {
      const res = await this.execRemote(`if [ -e ${shellQuote(targetRoot)} ]; then rm -rf ${shellQuote(targetRoot)} && echo REMOVED; fi`, {
        timeoutMs: 20_000,
      });
      return { removed: res.ok && res.stdout.includes('REMOVED') };
    }

    // workspace === 'share'
    const cleanupParts = [];
    if (remoteMirrorPath) {
      cleanupParts.push(
        `if [ -e ${shellQuote(targetRoot)} ]; then (git -C ${shellQuote(remoteMirrorPath)} worktree remove --force ${shellQuote(targetRoot)} || rm -rf ${shellQuote(targetRoot)}) && echo REMOVED; fi`,
      );
      cleanupParts.push(`git -C ${shellQuote(remoteMirrorPath)} worktree prune >/dev/null 2>&1 || true`);
      if (branch) {
        cleanupParts.push(`git -C ${shellQuote(remoteMirrorPath)} branch -D ${shellQuote(branch)} >/dev/null 2>&1 || true`);
      }
    } else {
      cleanupParts.push(`if [ -e ${shellQuote(targetRoot)} ]; then rm -rf ${shellQuote(targetRoot)} && echo REMOVED; fi`);
    }
    const res = await this.execRemote(cleanupParts.join('\n'), { timeoutMs: 25_000 });
    return { removed: res.ok && res.stdout.includes('REMOVED') };
  }

  async syncWorkspaceBack({ localRepoRoot, workspace, cwd, branch, remoteMirrorPath, baseSha = null }) {
    if (!branch) {
      return {
        synced: false,
        node: this.id,
        branch: null,
        note: 'Worker uses an "inherit" workspace with no dedicated Git branch to fetch.',
      };
    }
    if (!localRepoRoot) {
      throw new Error('Local repository root is required to sync a remote branch back.');
    }

    const inspectCmd = [
      `if [ -d ${shellQuote(cwd)} ]; then`,
      `  git -C ${shellQuote(cwd)} rev-parse --verify ${shellQuote(`refs/heads/${branch}`)} 2>/dev/null | sed 's/^/COMMIT /'`,
      `  git -C ${shellQuote(cwd)} status --porcelain 2>/dev/null | sed 's/^/DIRTY /'`,
      'fi',
    ].join('\n');
    const inspectRes = await this.execRemote(inspectCmd, { timeoutMs: 15_000 });
    let remoteCommit = null;
    const dirtyFiles = [];
    if (inspectRes.ok) {
      for (const line of inspectRes.stdout.split(/\r?\n/)) {
        if (line.startsWith('COMMIT ')) remoteCommit = line.slice(7).trim();
        else if (line.startsWith('DIRTY ')) {
          const item = line.slice(6).trim();
          if (item) dirtyFiles.push(item);
        }
      }
    }

    const fetchSource = workspace === 'share' && remoteMirrorPath ? remoteMirrorPath : cwd;
    if (!fetchSource) {
      throw new Error(`No remote Git path recorded for branch "${branch}" on node "${this.id}".`);
    }

    const currentLocalBranch = await getCurrentBranch(localRepoRoot);
    const localRef =
      currentLocalBranch === branch ? `refs/remotes/pi-swarm/${this.id}/${branch}` : `refs/heads/${branch}`;
    const remoteUrl = this.#remoteGitUrl(fetchSource);
    const fetchRes = await this.#runLocalGit(localRepoRoot, [
      'fetch',
      '--no-tags',
      remoteUrl,
      `+refs/heads/${branch}:${localRef}`,
    ]);
    if (!fetchRes.ok) {
      throw new Error(
        `Failed to fetch branch "${branch}" from node "${this.id}": ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`,
      );
    }

    let commitsAhead = null;
    const compareBase = baseSha || 'HEAD';
    const countRes = await this.#runLocalGit(localRepoRoot, ['rev-list', '--count', `${compareBase}..${localRef}`]);
    if (countRes.ok) {
      const n = Number(countRes.stdout.trim());
      if (Number.isInteger(n)) commitsAhead = n;
    }

    if (!remoteCommit) {
      const revRes = await this.#runLocalGit(localRepoRoot, ['rev-parse', localRef]);
      if (revRes.ok) remoteCommit = revRes.stdout.trim();
    }

    const warning =
      dirtyFiles.length > 0
        ? `Remote workspace on "${this.id}" still has ${dirtyFiles.length} uncommitted file(s); ask the worker to commit before merging.`
        : undefined;

    return {
      synced: true,
      node: this.id,
      branch,
      local_ref: localRef,
      commit: remoteCommit,
      commits_ahead: commitsAhead,
      dirty_files: dirtyFiles,
      ...(currentLocalBranch === branch
        ? { note: `Branch "${branch}" is currently checked out locally; fetched into "${localRef}" instead.` }
        : {}),
      ...(warning ? { warning } : {}),
    };
  }

  async readSessionFile(sessionFile) {
    if (!sessionFile) return null;
    const res = await this.execRemote(
      `if [ -f ${shellQuote(sessionFile)} ]; then cat ${shellQuote(sessionFile)}; else exit 44; fi`,
      { timeoutMs: 15_000 },
    );
    if (!res.ok) return null;
    return res.stdout;
  }

  async prepareSession({ swarmId, workerName, forkSource }) {
    const safeSwarmId = assertSafeSegment(swarmId, 'swarmId');
    const safeWorker = assertSafeSegment(workerName, 'workerName');
    const remoteDataDir = await this.ensureRemoteDataDir();
    const sessionDir = `${remoteDataDir}/swarms/${safeSwarmId}/sessions`;
    const sessionFile = `${sessionDir}/${safeWorker}.jsonl`;

    const mkRes = await this.execRemote(`mkdir -p ${shellQuote(sessionDir)}`, { timeoutMs: 10_000 });
    if (!mkRes.ok) {
      throw new Error(`Failed to create remote session dir on node "${this.id}": ${mkRes.stderr.trim()}`);
    }

    let forkFromSession = null;
    if (forkSource && forkSource.sessionFile) {
      if (forkSource.nodeId === this.id) {
        const exists = await this.execRemote(`test -f ${shellQuote(forkSource.sessionFile)}`, { timeoutMs: 10_000 });
        if (!exists.ok) {
          throw new Error(
            `Cannot fork session on node "${this.id}": source file "${forkSource.sessionFile}" was not found.`,
          );
        }
        forkFromSession = forkSource.sessionFile;
      } else {
        const raw = await forkSource.driver.readSessionFile(forkSource.sessionFile);
        if (raw === null) {
          throw new Error(
            `Cannot fork cross-node session from node "${forkSource.nodeId}": session file "${forkSource.sessionFile}" was not found.`,
          );
        }
        const staged = `${sessionDir}/_fork-${safeWorker}.jsonl`;
        const up = await this.execRemote(`cat > ${shellQuote(staged)}`, { stdin: raw, timeoutMs: 20_000 });
        if (!up.ok) {
          throw new Error(`Failed to upload forked session to node "${this.id}": ${up.stderr.trim()}`);
        }
        forkFromSession = staged;
      }
    }

    return {
      sessionDir,
      sessionFile,
      forkFromSession,
      skipLocalForkExistsCheck: true,
    };
  }

  async prepareWorkerLaunch({ args, cwd, env, extensionPath, ipcServer, swarmId, memberName }) {
    await this.ensureMaster();
    const ipcUrl = await this.ensureIpcUrl(ipcServer);
    const remoteDataDir = await this.ensureRemoteDataDir();
    const remoteExtension = await this.ensureRemoteExtension(extensionPath);

    // Replace `-e <localExtensionPath>` with the staged remote extension path.
    const remoteArgs = [...args];
    for (let i = 0; i < remoteArgs.length - 1; i++) {
      if (remoteArgs[i] === '-e') {
        remoteArgs[i + 1] = remoteExtension;
      }
    }

    const safeSwarmId = assertSafeSegment(swarmId, 'swarmId');
    const safeMember = assertSafeSegment(memberName, 'memberName');
    const pidsDir = `${remoteDataDir}/pids`;
    const pidFile = `${pidsDir}/${safeSwarmId}-${safeMember}.pid`;

    const envAssignments = [];
    const mergedEnv = {
      ...(this.config.env && typeof this.config.env === 'object' ? this.config.env : {}),
      ...env,
      PI_SWARM_IPC_URL: ipcUrl,
    };
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (!ENV_KEY_RE.test(k) || v === undefined || v === null) continue;
      envAssignments.push(`${k}=${shellQuote(String(v))}`);
    }

    const piCmd = [shellQuote(this.piBinary), ...remoteArgs.map(shellQuote)].join(' ');
    const remoteCmd = [
      this.#pathPrefixCmd(),
      `mkdir -p ${shellQuote(pidsDir)}`,
      `&& cd ${shellQuote(cwd)}`,
      `&& printf '%s\\n' "$$" > ${shellQuote(pidFile)}`,
      `&& exec env ${envAssignments.join(' ')} ${piCmd}`,
    ].join(' ');

    return {
      command: this.sshBin,
      spawnArgs: [...this.#sshMuxArgs(), '-T', this.#endpointTarget(), remoteCmd],
      spawnOptions: {
        stdio: ['pipe', 'pipe', 'pipe'],
      },
      remote: true,
      forceKillRemote: async (signal = 'TERM') => {
        const sig = signal === 'KILL' ? 'KILL' : 'TERM';
        const killCmd = `if [ -f ${shellQuote(pidFile)} ]; then pid=$(cat ${shellQuote(pidFile)} 2>/dev/null); [ -n "$pid" ] && kill -${sig} "$pid" 2>/dev/null || true; fi`;
        await this.execRemote(killCmd, { timeoutMs: 5_000 }).catch(() => {});
      },
      cleanup: async () => {
        if (!this.#masterProc || this.#masterExited) return;
        await this.execRemote(`rm -f ${shellQuote(pidFile)}`, { timeoutMs: 5_000 }).catch(() => {});
      },
    };
  }

  async close() {
    this.#remoteIpcUrl = null;
    if (this.#masterProc && !this.#masterExited) {
      try {
        await execFileAsync(
          this.sshBin,
          ['-S', this.controlPath, '-O', 'exit', ...this.#sshCommonArgs(), this.#endpointTarget()],
          {
            encoding: 'utf8',
            timeout: 3_000,
          },
        );
      } catch {
        // Fallback to killing local master process directly.
      }
      if (this.#masterProc && !this.#masterExited) {
        try {
          this.#masterProc.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
    }
    this.#masterProc = null;
    this.#masterExited = true;
    try {
      rmSync(this.controlDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure.
    }
  }
}
