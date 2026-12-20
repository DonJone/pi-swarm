/**
 * Wave 2 config, security, and edge-case coverage for the open-source release.
 *
 * NOTE: Some assertions in this file exercise contracts that other Wave 2
 * workers (arch-config, core-storage) are implementing concurrently on
 * their own branches (resolvePiBinary export, DEFAULT_MODEL = "",
 * removeWorkspace traversal guard, ipc-server long-path fallback). These
 * tests are expected to fail until those branches are merged. They are not
 * flaky; they document the locked Wave 2 contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODEL } from '../src/board-store.mjs';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';
import { parseMentions } from '../src/mentions.mjs';
import { createWorkspace, removeWorkspace } from '../src/workspace.mjs';
import { toFileUri } from '../ui/src/bridge/mcp-client.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PI = join(__dirname, 'mock-pi.mjs');

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

// ---------------------------------------------------------------------------
// Model / binary configuration resolution
// ---------------------------------------------------------------------------

test('board-store DEFAULT_MODEL is the empty string (use the pi CLI own default)', () => {
  assert.equal(DEFAULT_MODEL, '');
});

test('PI_SWARM_DEFAULT_MODEL overrides the built-in empty default for newly added workers', async () => {
  await withEnv('PI_SWARM_DEFAULT_MODEL', 'acme/coder-pro', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-cfg-model-'));
    const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI });
    const ipc = new IpcServer(dataDir, hub);
    try {
      hub.setSocketPath(await ipc.start());
      await hub.handleAction({ action: 'title', title: 'Env Default Model', repoRoot: dataDir });
      const worker = await hub.handleAction({ action: 'add', name: 'worker1', brief: 'IDLE_ONLY' });
      assert.match(worker.model, /^acme\/coder-pro(:|$)/, `Expected PI_SWARM_DEFAULT_MODEL to seed the base model, got "${worker.model}".`);
    } finally {
      await hub.shutdown();
      await ipc.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

test('resolvePiBinary precedence: explicit arg > PI_SWARM_PI_BIN > PI_BINARY > "pi"', async () => {
  const { resolvePiBinary } = await import('../src/pi-worker.mjs');
  assert.equal(typeof resolvePiBinary, 'function', 'src/pi-worker.mjs must export resolvePiBinary().');
  withEnv('PI_SWARM_PI_BIN', undefined, () => {
    withEnv('PI_BINARY', undefined, () => {
      assert.equal(resolvePiBinary(), 'pi');
    });
    withEnv('PI_BINARY', '/opt/bin/pi-legacy', () => {
      assert.equal(resolvePiBinary(), '/opt/bin/pi-legacy');
      withEnv('PI_SWARM_PI_BIN', '/opt/bin/pi-swarm', () => {
        assert.equal(resolvePiBinary(), '/opt/bin/pi-swarm');
        assert.equal(resolvePiBinary('/explicit/pi'), '/explicit/pi');
      });
    });
  });
});

test('Spawning a worker with a missing pi binary surfaces an actionable error mentioning pi or PI_SWARM_PI_BIN', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-cfg-missing-pi-'));
  const hub = new SwarmHub({ dataDir, piBinary: join(dataDir, 'no-such-pi-binary') });
  const ipc = new IpcServer(dataDir, hub);
  try {
    hub.setSocketPath(await ipc.start());
    await hub.handleAction({ action: 'title', title: 'Missing Pi', repoRoot: dataDir });
    await assert.rejects(
      () => hub.handleAction({ action: 'add', name: 'worker1', brief: 'IDLE_ONLY' }),
      /pi|PI_SWARM_PI_BIN/i,
    );
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Workspace security: traversal guard and non-Git directory handling
// ---------------------------------------------------------------------------

test('removeWorkspace rejects a cwd outside workspacesDir (path traversal protection)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-ws-sec-'));
  try {
    const workspacesDir = join(root, 'workspaces', 'sw-test');
    mkdirSync(workspacesDir, { recursive: true });
    const outsideDir = join(root, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keep.txt'), 'do not delete\n', 'utf8');

    await assert.rejects(
      () => removeWorkspace({ workspace: 'branch', parentCwd: root, cwd: outsideDir, branch: null, workspacesDir }),
      /outside|workspacesDir|not allowed/i,
      'removeWorkspace must refuse to delete a directory outside workspacesDir.',
    );
    assert.equal(existsSync(outsideDir), true, 'The directory outside workspacesDir must survive the rejected call.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createWorkspace rejects a targetPath outside workspacesDir (path traversal protection)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-ws-create-sec-'));
  try {
    const workspacesDir = join(root, 'workspaces', 'sw-test');
    mkdirSync(workspacesDir, { recursive: true });
    const outsideTarget = join(root, 'outside-target');

    await assert.rejects(
      () =>
        createWorkspace({
          mode: 'branch',
          parentCwd: root,
          targetPath: outsideTarget,
          branchName: 'evil',
          workspacesDir,
        }),
      /outside|workspacesDir|not allowed/i,
      'createWorkspace must refuse to provision a targetPath outside workspacesDir.',
    );
    assert.equal(existsSync(outsideTarget), false, 'No workspace must be created outside workspacesDir.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createWorkspace: inherit succeeds on a non-Git directory; share and branch fail with a clear error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-nongit-'));
  try {
    const plainDir = join(root, 'plain');
    mkdirSync(plainDir, { recursive: true });

    const inh = await createWorkspace({ mode: 'inherit', parentCwd: plainDir, targetPath: join(root, 'unused'), branchName: 'b' });
    assert.equal(inh.workspace, 'inherit');
    assert.equal(inh.cwd, plainDir);

    await assert.rejects(
      () => createWorkspace({ mode: 'share', parentCwd: plainDir, targetPath: join(root, 'ws', 'a'), branchName: 'a' }),
      /git repository/i,
    );
    await assert.rejects(
      () => createWorkspace({ mode: 'branch', parentCwd: plainDir, targetPath: join(root, 'ws', 'b'), branchName: 'b' }),
      /git repository/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Mentions: long fenced code blocks
// ---------------------------------------------------------------------------

test('mentions.mjs strips 4+ backtick and 4+ tilde fences without leaking @mentions', () => {
  const known = ['coordinator', 'alpha', 'beta'];
  const text = [
    '@coordinator See example below.',
    '````js',
    '// @alpha inside a 4-backtick fence must not wake anyone',
    'const s = "@beta";',
    '````',
    '~~~~',
    '@alpha inside a 4-tilde fence',
    '~~~~',
    'Real mention outside any fence: @beta.',
  ].join('\n');
  const res = parseMentions(text, known);
  assert.deepEqual([...res.mentions].sort(), ['beta', 'coordinator']);
});

test('mentions.mjs handles an unterminated long fence without crashing or losing prior mentions', () => {
  const known = ['coordinator', 'alpha'];
  const text = '@coordinator start\n````\n@alpha inside an unterminated fence';
  const res = parseMentions(text, known);
  assert.ok(res.mentions.includes('coordinator'), 'A mention before an unterminated fence must still be found.');
});

// ---------------------------------------------------------------------------
// IPC socket security: POSIX permissions and long-path fallback
// ---------------------------------------------------------------------------

test('IpcServer creates a POSIX socket with 0o600 permissions', { skip: process.platform === 'win32' }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-ipc-sec-'));
  const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI });
  const ipc = new IpcServer(dataDir, hub);
  try {
    const socketPath = await ipc.start();
    const mode = statSync(socketPath).mode & 0o777;
    assert.equal(mode, 0o600, `Expected socket mode 0o600, got 0o${mode.toString(8)}.`);
  } finally {
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test(
  'IpcServer falls back to a short hashed socket path under the OS temp dir when the data dir path is too long',
  { skip: process.platform === 'win32' },
  async () => {
    const longDataDir = mkdtempSync(join(tmpdir(), `pi-swarm-ipc-long-${'x'.repeat(60)}-`));
    const hub = new SwarmHub({ dataDir: longDataDir, piBinary: MOCK_PI });
    const ipc = new IpcServer(longDataDir, hub);
    try {
      const socketPath = await ipc.start();
      assert.ok(
        Buffer.byteLength(socketPath) <= 100,
        `Socket path must stay under the platform sun_path limit, got ${Buffer.byteLength(socketPath)} bytes: ${socketPath}`,
      );
    } finally {
      await ipc.close();
      rmSync(longDataDir, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------------------
// Panel bridge: toFileUri baseDir containment
// ---------------------------------------------------------------------------

test('toFileUri rejects ".." traversal that resolves outside baseDir', () => {
  const baseDir = '/repo/workspace';
  assert.equal(
    toFileUri('../../etc/passwd', baseDir),
    null,
    'A relative path escaping baseDir via ".." must return null, not a URI outside baseDir.',
  );
  assert.equal(
    toFileUri('../sibling/secret.txt', baseDir),
    null,
    'A relative path landing just outside baseDir must also return null.',
  );
  // Sanity: a path that stays within baseDir still resolves normally.
  assert.equal(toFileUri('src/file.js', baseDir), 'file:///repo/workspace/src/file.js');
});

// ---------------------------------------------------------------------------
// Panel bundle: Content-Security-Policy hardening
// ---------------------------------------------------------------------------

test(
  'dist/panel.html ships a strict Content-Security-Policy meta tag (hashed script-src, locked-down sinks)',
  { skip: !existsSync(join(repoRoot, 'dist', 'panel.html')) },
  () => {
    const html = readFileSync(join(repoRoot, 'dist', 'panel.html'), 'utf8');
    const match = html.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/i);
    assert.ok(match, 'dist/panel.html must contain a Content-Security-Policy meta tag.');
    const csp = match[0];
    assert.match(csp, /script-src 'sha256-/, 'script-src must be a build-time hash, not unsafe-inline.');
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, 'script-src must not allow unsafe-inline.');
    assert.match(csp, /object-src 'none'/, 'object-src must be locked to none.');
    assert.match(csp, /base-uri 'none'/, 'base-uri must be locked to none.');
    assert.match(csp, /form-action 'none'/, 'form-action must be locked to none.');
  },
);
