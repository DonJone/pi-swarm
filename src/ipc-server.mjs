/**
 * Dual-mode HTTP IPC server for pi workers -> Hub communication.
 * - Local workers use a Unix domain socket (POSIX, 0600) or named pipe (Windows).
 * - Remote SSH/LAN workers use an on-demand HTTP TCP listener (loopback for SSH reverse
 *   tunnels by default, or LAN bind host when configured).
 * Authenticates every request with a per-worker secret token.
 */
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const MAX_BODY_BYTES = 1024 * 1024;
// Keep headroom under the POSIX sun_path limit (about 104 bytes on macOS, 108 on Linux).
const MAX_SOCKET_PATH_LEN = 100;

function formatUrlHost(host) {
  const h = String(host || '127.0.0.1').trim();
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

/**
 * Resolve the IPC transport address for this platform.
 * Windows has no POSIX domain sockets: use a randomized named pipe instead.
 * On POSIX, place the socket inside an owner-only (0700) directory, falling back to
 * a short hashed directory under the OS tmpdir when dataDir is too long for sun_path.
 */
function resolveSocketPath(dataDir) {
  if (process.platform === 'win32') {
    const nonce = randomBytes(8).toString('hex');
    return {
      socketPath: `\\\\.\\pipe\\pi-swarm-${process.pid}-${nonce}`,
      socketDir: null,
      cleanupDir: false,
    };
  }
  const preferredDir = join(dataDir, 'ipc');
  const preferred = join(preferredDir, `ipc-${process.pid}.sock`);
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_LEN) {
    return { socketPath: preferred, socketDir: preferredDir, cleanupDir: false };
  }
  const hash = createHash('sha1').update(dataDir).digest('hex').slice(0, 8);
  const shortDir = join(tmpdir(), `pisw-${hash}-${process.pid}`);
  return { socketPath: join(shortDir, 's.sock'), socketDir: shortDir, cleanupDir: true };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export class IpcServer {
  constructor(dataDir, hub, { tcpHost = '127.0.0.1', tcpPort = 0, advertiseHost = null } = {}) {
    this.dataDir = dataDir;
    this.hub = hub;
    const resolved = resolveSocketPath(dataDir);
    this.socketPath = resolved.socketPath;
    this.socketDir = resolved.socketDir;
    this.cleanupDir = resolved.cleanupDir;
    this.server = null;

    this.defaultTcpHost = tcpHost || '127.0.0.1';
    this.defaultTcpPort = Number.isInteger(tcpPort) && tcpPort >= 0 ? tcpPort : 0;
    this.defaultAdvertiseHost = advertiseHost || null;
    this.tcpServer = null;
    this.tcpInfo = null;
    this._tcpStartPromise = null;
  }

  async #handleRequest(req, res) {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const token = req.headers['x-pi-swarm-token'];
      const auth = this.hub.authenticateWorker(typeof token === 'string' ? token : '');
      if (!auth) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized worker token' });
        return;
      }

      const params = await readJsonBody(req);
      const urlPath = (req.url || '/').split('?')[0];
      const { swarmId, memberName } = auth;

      let result;
      switch (urlPath) {
        case '/swarm':
          result = await this.hub.handleAction({
            swarmId,
            requester: memberName,
            action: params.action,
            name: params.name,
            brief: params.brief,
            n: params.n,
            tasks: params.tasks,
            model: params.model,
            thinking: params.thinking,
            fork: params.fork,
            workspace: params.workspace,
            node: params.node,
            all: Boolean(params.all),
            reason: params.reason,
          });
          break;
        case '/post':
          result = await this.hub.postMessage({
            swarmId,
            agent: memberName,
            text: params.text,
          });
          break;
        case '/read':
          result = this.hub.readBoard({
            swarmId,
            reader: memberName,
            sinceSeq: params.since_seq,
            limit: params.limit,
          });
          break;
        default:
          sendJson(res, 404, { ok: false, error: `Unknown IPC endpoint: ${urlPath}` });
          return;
      }

      sendJson(res, 200, { ok: true, data: result });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async start() {
    if (process.platform !== 'win32') {
      const sockDir = this.socketDir || dirname(this.socketPath);
      mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(sockDir, 0o700);
      } catch (err) {
        process.stderr.write(`[pi-swarm] Warning: failed to set 0700 on IPC dir "${sockDir}": ${err?.message || err}\n`);
      }
      if (existsSync(this.socketPath)) {
        try {
          unlinkSync(this.socketPath);
        } catch {
          // Ignore stale unlink race.
        }
      }
    }

    this.server = http.createServer((req, res) => {
      void this.#handleRequest(req, res);
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        this.server.off('error', reject);
        if (process.platform !== 'win32') {
          try {
            chmodSync(this.socketPath, 0o600);
          } catch (err) {
            process.stderr.write(
              `[pi-swarm] Warning: failed to set 0600 on IPC socket "${this.socketPath}": ${err?.message || err}\n`,
            );
          }
        }
        resolve();
      });
    });

    return this.socketPath;
  }

  /**
   * Lazily start an HTTP TCP listener for remote workers (loopback by default for SSH
   * reverse tunnels, or an explicit LAN bind host for direct TCP mode).
   */
  async ensureTcpServer({ host = this.defaultTcpHost, port = this.defaultTcpPort, advertiseHost = this.defaultAdvertiseHost } = {}) {
    if (this.tcpInfo) return this.tcpInfo;
    if (this._tcpStartPromise) return this._tcpStartPromise;

    const bindHost = String(host || '127.0.0.1').trim();
    const bindPort = Number.isInteger(port) && port >= 0 ? port : 0;

    this._tcpStartPromise = (async () => {
      const server = http.createServer((req, res) => {
        void this.#handleRequest(req, res);
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(bindPort, bindHost, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
      const publicHost = advertiseHost || (bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost);
      this.tcpServer = server;
      this.tcpInfo = {
        host: bindHost,
        port: actualPort,
        advertiseHost: publicHost,
        url: `http://${formatUrlHost(publicHost)}:${actualPort}`,
      };
      return this.tcpInfo;
    })();

    try {
      return await this._tcpStartPromise;
    } catch (err) {
      this._tcpStartPromise = null;
      throw err;
    }
  }

  async close() {
    const closes = [];
    if (this.server) {
      const srv = this.server;
      this.server = null;
      closes.push(new Promise((resolve) => srv.close(() => resolve())));
    }
    if (this.tcpServer) {
      const srv = this.tcpServer;
      this.tcpServer = null;
      this.tcpInfo = null;
      this._tcpStartPromise = null;
      closes.push(new Promise((resolve) => srv.close(() => resolve())));
    }
    if (closes.length > 0) {
      await Promise.allSettled(closes);
    }
    if (process.platform !== 'win32' && existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
    if (process.platform !== 'win32' && this.cleanupDir && this.socketDir && existsSync(this.socketDir)) {
      try {
        rmdirSync(this.socketDir);
      } catch {
        // Ignore cleanup failure if non-empty.
      }
    }
  }
}
