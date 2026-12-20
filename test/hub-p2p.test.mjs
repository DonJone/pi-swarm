import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../src/pi-worker.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PI = join(__dirname, 'mock-pi.mjs');
const MCP_SERVER = join(__dirname, '..', 'src', 'mcp-server.mjs');

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  };
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { env });
  writeFileSync(join(dir, 'README.md'), 'test\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', '-A'], { env });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { env });
}

async function withHub(fn, hubOpts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-hub-'));
  const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI, ...hubOpts });
  const ipc = new IpcServer(dataDir, hub);
  const socketPath = await ipc.start();
  hub.setSocketPath(socketPath);
  try {
    await fn({ dataDir, hub, ipc });
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('Peer-to-peer @mention wakeup works without explicit init or worker swarm_wait', async () => {
  await withHub(async ({ dataDir, hub }) => {
    // Calling add directly auto-creates the swarm (no swarm_init required).
    const beta = await hub.handleAction({
      action: 'add',
      name: 'beta',
      brief: 'Wait until @alpha asks for NEED_VALUE',
      repoRoot: dataDir,
    });
    assert.ok(beta.swarm_id);

    await hub.handleAction({
      action: 'add',
      name: 'alpha',
      brief: 'ASK_BETA_THEN_REPORT to coordinator',
    });

    const res = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.equal(res.reason, 'mentioned_coordinator');
    assert.ok(res.new_messages.some((m) => m.agent === 'alpha' && m.text.includes('Final combined answer: 42')));

    const board = hub.readBoard({ sinceSeq: 0 });
    assert.ok(board.messages.some((m) => m.agent === 'alpha' && m.mentions.includes('beta')));
    assert.ok(board.messages.some((m) => m.agent === 'beta' && m.mentions.includes('alpha')));
  });
});

test('Worker permissions: helpers, parent-only kill/model, and coordinator-only title', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'title', title: 'Permissions', repoRoot: dataDir });
    await hub.handleAction({ action: 'add', name: 'outsider', brief: 'IDLE_ONLY' });
    await hub.handleAction({ action: 'add', name: 'owner', brief: 'SPAWN_AND_PERM_TEST' });

    const res = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.equal(res.reason, 'mentioned_coordinator');
    assert.ok(res.new_messages.some((m) => m.agent === 'owner' && m.text.includes('PERMISSION_CHECK_PASSED')));

    const status = hub.getStatus();
    const sub = status.members.find((m) => m.name === 'subhelper');
    assert.equal(sub.status, 'killed');
    assert.equal(sub.parent, 'owner');
  });
});

test('Sharded tasks[] and homogeneous n spawning create <name>-1..k workers', async () => {
  await withHub(async ({ dataDir, hub }) => {
    const sharded = await hub.handleAction({
      action: 'add',
      name: 'shard',
      brief: 'REPORT_ENV',
      tasks: ['part A', 'part B'],
      repoRoot: dataDir,
    });
    assert.equal(sharded.workers.length, 2);
    assert.deepEqual(
      sharded.workers.map((w) => w.name),
      ['shard-1', 'shard-2'],
    );

    const copies = await hub.handleAction({
      action: 'add',
      name: 'clone',
      brief: 'IDLE_ONLY',
      n: 3,
    });
    assert.equal(copies.workers.length, 3);
    assert.deepEqual(
      copies.workers.map((w) => w.name),
      ['clone-1', 'clone-2', 'clone-3'],
    );

    await assert.rejects(
      hub.handleAction({ action: 'add', name: 'bad', brief: 'x', n: 2, tasks: ['a', 'b'] }),
      /not both/,
    );
  });
});

test('Workspaces (inherit, share, branch), helper inheritance, and kill cleanup without killing helpers', async () => {
  await withHub(async ({ dataDir, hub }) => {
    const repoDir = join(dataDir, 'git-repo');
    initGitRepo(repoDir);

    await hub.handleAction({ action: 'title', title: 'Workspace Test', repoRoot: repoDir });

    // Spawn parentw in a "share" git worktree; it spawns childw with workspace="inherit" (inheriting parentw's worktree).
    const parentw = await hub.handleAction({
      action: 'add',
      name: 'parentw',
      workspace: 'share',
      brief: 'SPAWN_HELPER_AND_STAY',
    });
    assert.equal(parentw.workspace, 'share');
    assert.ok(parentw.branch.startsWith('pi-swarm/'));
    assert.equal(existsSync(parentw.cwd), true);

    const w1 = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    const childMsg = w1.new_messages.find((m) => m.agent === 'childw' && m.text.includes('ENV'));
    assert.ok(childMsg, 'Expected childw to report its inherited cwd');
    assert.ok(
      childMsg.text.includes(`cwd=${realpathSync(parentw.cwd)}`),
      `Expected childw to inherit parentw cwd: ${childMsg.text}`,
    );

    // Spawn isolated "branch" clone worker.
    const branchw = await hub.handleAction({
      action: 'add',
      name: 'branchw',
      workspace: 'branch',
      brief: 'IDLE_ONLY',
    });
    assert.equal(branchw.workspace, 'branch');
    assert.equal(existsSync(branchw.cwd), true);

    // Wait for idle before killing.
    await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });

    // Kill parentw: deletes its share workspace, does NOT kill childw.
    const killParent = await hub.handleAction({ action: 'kill', name: 'parentw' });
    assert.equal(killParent.status, 'killed');
    assert.equal(killParent.workspace_removed, true);
    assert.equal(existsSync(parentw.cwd), false);

    const status = hub.getStatus();
    assert.equal(status.members.find((m) => m.name === 'parentw').status, 'killed');
    assert.equal(status.members.find((m) => m.name === 'childw').status, 'waiting');

    // Kill branchw: deletes its clone directory.
    const killBranch = await hub.handleAction({ action: 'kill', name: 'branchw' });
    assert.equal(killBranch.workspace_removed, true);
    assert.equal(existsSync(branchw.cwd), false);
  });
});

test('Model switching preserves conversation, resumes worker, and supports self-switch', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'title', title: 'Model Switch', repoRoot: dataDir });
    await hub.handleAction({ action: 'add', name: 'w1', brief: 'IDLE_ONLY' });
    await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });

    // Coordinator switches waiting w1 to openai/gpt-5:low (by display name or provider/id).
    const switched = await hub.handleAction({
      action: 'model',
      name: 'w1',
      model: 'openai/gpt-5:low',
      reason: 'quota limit',
    });
    assert.equal(switched.model, 'openai/gpt-5:low');

    const w1Res = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.ok(
      w1Res.new_messages.some((m) => m.agent === 'w1' && m.text.includes('RESUMED_ON_MODEL=openai/gpt-5') && m.text.includes('thinking=low')),
      `Expected w1 to resume on new model, got: ${JSON.stringify(w1Res.new_messages)}`,
    );

    // Worker self-switch during its own turn settles cleanly and resumes on new model.
    await hub.handleAction({ action: 'add', name: 'w2', brief: 'SELF_SWITCH_MODEL' });
    const w2Res = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.ok(
      w2Res.new_messages.some((m) => m.agent === 'w2' && m.text.includes('RESUMED_ON_MODEL=openai/gpt-5') && m.text.includes('thinking=medium')),
      `Expected w2 self-switch resume, got: ${JSON.stringify(w2Res.new_messages)}`,
    );

    // Reject switching a working worker from outside.
    await hub.handleAction({ action: 'add', name: 'busy', brief: 'HANG_SILENTLY' });
    await assert.rejects(
      hub.handleAction({ action: 'model', name: 'busy', model: 'openai/gpt-5' }),
      /currently working/,
    );
  });
});

test('Thinking tiers: direct workers default to medium, nested helpers to low, explicit model overrides', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'title', title: 'Thinking Tiers', repoRoot: dataDir });

    // Depth 1 (direct worker from coordinator) -> medium
    const w1 = await hub.handleAction({
      action: 'add',
      name: 'lead',
      brief: 'REPORT_ENV',
    });
    assert.equal(w1.model, 'default:medium');

    // Depth 2 (helper spawned by depth-1 worker) -> low
    const w2 = await hub.handleAction({
      requester: 'lead',
      action: 'add',
      name: 'leaf',
      brief: 'REPORT_ENV',
    });
    assert.equal(w2.model, 'default:low');

    // Depth 3 (sub-helper spawned by depth-2 worker) -> low
    const w3 = await hub.handleAction({
      requester: 'leaf',
      action: 'add',
      name: 'subleaf',
      brief: 'IDLE_ONLY',
    });
    assert.equal(w3.model, 'default:low');

    // Explicit model overrides tier default
    const explicitLead = await hub.handleAction({
      action: 'add',
      name: 'highlead',
      model: 'acme/coder-pro:high',
      brief: 'IDLE_ONLY',
    });
    assert.equal(explicitLead.model, 'acme/coder-pro:high');

    // Changing swarm default_model preserves base model while applying tier thinking levels
    await hub.handleAction({
      action: 'model',
      name: 'coordinator',
      model: 'openai/gpt-5:high',
    });
    const customMid = await hub.handleAction({
      action: 'add',
      name: 'mid2',
      brief: 'IDLE_ONLY',
    });
    assert.equal(customMid.model, 'openai/gpt-5:medium');

    const customLow = await hub.handleAction({
      requester: 'mid2',
      action: 'add',
      name: 'low2',
      brief: 'IDLE_ONLY',
    });
    assert.equal(customLow.model, 'openai/gpt-5:low');
  });
});

test('Stopped worker revives on @mention; killed worker cannot revive; fork branches worker session', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'title', title: 'Lifecycle', repoRoot: dataDir });
    await hub.handleAction({ action: 'add', name: 'phoenix', brief: 'IDLE_ONLY' });
    await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });

    // Fork phoenix into forkedw.
    await hub.handleAction({ action: 'add', name: 'forkedw', fork: 'phoenix', brief: 'REPORT_ENV' });
    const forkWait = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    const forkMsg = forkWait.new_messages.find((m) => m.agent === 'forkedw');
    assert.ok(forkMsg && forkMsg.text.includes('phoenix.jsonl'), `Expected forkedw to receive --fork session, got: ${forkMsg?.text}`);

    // Forking coordinator gives a clear error.
    await assert.rejects(
      hub.handleAction({ action: 'add', name: 'badfork', fork: 'coordinator', brief: 'x' }),
      /Cannot fork "coordinator"/,
    );

    // Crash phoenix -> becomes stopped and emits [SYSTEM] notice.
    await hub.postMessage({ agent: 'coordinator', text: '@phoenix CRASH_NOW' });
    const crashWait = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.ok(crashWait.new_messages.some((m) => m.agent === 'system' && m.text.includes('stopped')));
    assert.equal(hub.getStatus().members.find((m) => m.name === 'phoenix').status, 'stopped');

    // Mentioning stopped phoenix revives it cleanly.
    await hub.postMessage({ agent: 'coordinator', text: '@phoenix PING_REVIVE' });
    const reviveWait = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.ok(reviveWait.new_messages.some((m) => m.agent === 'phoenix' && m.text.includes('REVIVED phoenix')));
    await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 5 });
    assert.equal(hub.getStatus().members.find((m) => m.name === 'phoenix').status, 'waiting');

    // Killing phoenix is permanent: subsequent mentions do not wake it.
    await hub.handleAction({ action: 'kill', name: 'phoenix' });
    const postAfterKill = await hub.postMessage({ agent: 'coordinator', text: '@phoenix PING_REVIVE' });
    assert.deepEqual(postAfterKill.woken, []);
    assert.equal(hub.getStatus().members.find((m) => m.name === 'phoenix').status, 'killed');
  });
});

test('swarm_wait supports mode="any" and honors MCP notifications/cancelled without losing unread posts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-mcp-'));
  const child = spawn(process.execPath, [MCP_SERVER, '--data-dir', dataDir], {
    env: { ...process.env, PI_BINARY: MOCK_PI },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && responses.has(msg.id)) {
        responses.get(msg.id)(msg);
        responses.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${method} timed out`)), 5000);
      responses.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'pi-swarm');

    const tools = await rpc(2, 'tools/list');
    const coreToolNames = tools.result.tools
      .map((t) => t.name)
      .filter((name) => name !== 'swarm_panel' && !name.startsWith('swarm_ui_'))
      .sort();
    assert.deepEqual(coreToolNames, ['swarm', 'swarm_post', 'swarm_read', 'swarm_wait']);

    const models = await rpc(3, 'tools/call', { name: 'swarm', arguments: { action: 'models' } });
    assert.ok(models.result.content[0].text.includes('coder-pro'));

    // Spawn a hanging worker and a delayed worker.
    await rpc(4, 'tools/call', {
      name: 'swarm',
      arguments: { action: 'add', name: 'hanger', brief: 'HANG_SILENTLY', repo_root: dataDir },
    });
    await rpc(5, 'tools/call', {
      name: 'swarm',
      arguments: { action: 'add', name: 'finisher', brief: 'SETTLE_AFTER_DELAY' },
    });

    // Send a long wait and cancel it immediately via notifications/cancelled.
    let waitResponded = false;
    responses.set(6, () => {
      waitResponded = true;
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'swarm_wait', arguments: { timeout_seconds: 120 } },
      }) + '\n',
    );
    await new Promise((r) => setTimeout(r, 40));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 6, reason: 'client cancelled' },
      }) + '\n',
    );

    // Wait for finisher using mode="any" and verify its unread post was NOT lost on cancellation.
    const anyWait = await rpc(7, 'tools/call', {
      name: 'swarm_wait',
      arguments: { mode: 'any', timeout_seconds: 5 },
    });
    const anyData = JSON.parse(anyWait.result.content[0].text);
    assert.equal(waitResponded, false);
    assert.ok(anyData.new_messages.some((m) => m.agent === 'finisher' && m.text.includes('DELAYED_DONE')));

    // Clean shutdown removes IPC socket.
    const exited = new Promise((resolve) => child.once('exit', () => resolve()));
    child.stdin.end();
    await exited;
    assert.equal(existsSync(join(dataDir, `ipc-${child.pid}.sock`)), false);
  } finally {
    if (!child.killed) child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('swarm_wait mode="all_idle" waits for full batch or wait_for subset, and add tasks[] spawns in parallel', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'title', title: 'FastBatch', repoRoot: dataDir });

    const added = await hub.handleAction({
      action: 'add',
      name: 'batch',
      brief: 'Run slice',
      tasks: ['SETTLE_AFTER_DELAY', 'SETTLE_AFTER_DELAY'],
    });
    assert.equal(added.workers.length, 2);
    assert.deepEqual(
      added.workers.map((w) => w.name),
      ['batch-1', 'batch-2'],
    );

    // mode="all_idle" waits until both workers finish (not just the first @coordinator post).
    const allDone = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    assert.equal(allDone.reason, 'all_idle');
    assert.equal(allDone.timed_out, false);
    const doneAgents = new Set(allDone.new_messages.filter((m) => m.text.includes('DELAYED_DONE')).map((m) => m.agent));
    assert.deepEqual([...doneAgents].sort(), ['batch-1', 'batch-2']);

    // Spawn one hanging worker and one fast worker, and wait only for the fast subset via wait_for.
    await hub.handleAction({ action: 'add', name: 'slowpoke', brief: 'HANG_SILENTLY' });
    await hub.handleAction({ action: 'add', name: 'sprinter', brief: 'SETTLE_AFTER_DELAY' });

    const subsetDone = await hub.waitForEvent({
      mode: 'all_idle',
      waitFor: ['sprinter'],
      timeoutSeconds: 5,
    });
    assert.equal(subsetDone.reason, 'all_idle');
    assert.ok(subsetDone.new_messages.some((m) => m.agent === 'sprinter' && m.text.includes('DELAYED_DONE')));
    assert.equal(hub.getStatus().members.find((m) => m.name === 'slowpoke').status, 'working');

    const killed = await hub.handleAction({ action: 'kill', all: true });
    assert.equal(killed.killed_all, true);
    assert.equal(killed.killed.length, 4);
  });
});

test('Parallel tool calls keep accurate activity when fast tool finishes while slow tool stays running', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({
      action: 'add',
      title: 'ActivityTracking',
      name: 'runner',
      brief: 'PARALLEL_TOOLS_HOLD',
      repoRoot: dataDir,
    });
    await new Promise((r) => setTimeout(r, 120));
    const status = hub.getStatus();
    assert.equal(status.title, 'ActivityTracking');
    const runner = status.members.find((m) => m.name === 'runner');
    assert.equal(runner.status, 'working');
    assert.equal(runner.activity, 'bash: rg slow_query src');
  });
});

test('Zombie swarm isolation: new repo_root or finished swarm + title starts a fresh swarm', async () => {
  await withHub(async ({ dataDir, hub }) => {
    const repoA = join(dataDir, 'repo-a');
    const repoB = join(dataDir, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    const s1 = await hub.handleAction({ action: 'title', title: 'Swarm A', repoRoot: repoA });
    await hub.handleAction({ action: 'add', name: 'w1', brief: 'IDLE_ONLY' });
    await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    await hub.handleAction({ action: 'kill', all: true });

    // After all workers are killed, calling title without swarm_id creates a fresh swarm (no zombie hijack).
    const s2 = await hub.handleAction({ action: 'title', title: 'Swarm A2', repoRoot: repoA });
    assert.notEqual(s2.swarm_id, s1.swarm_id);
    assert.equal(hub.getStatus().members.length, 1); // Only coordinator.

    // Calling add with a different repo_root creates a fresh swarm in repoB with inline title.
    const wB = await hub.handleAction({
      action: 'add',
      title: 'Swarm B',
      name: 'wb',
      brief: 'IDLE_ONLY',
      repoRoot: repoB,
    });
    assert.notEqual(wB.swarm_id, s2.swarm_id);
    assert.equal(hub.getStatus().title, 'Swarm B');
    assert.equal(realpathSync(hub.getStatus().repo_root), realpathSync(repoB));
  });
});

test('Heterogeneous tasks[], thinking shortcut on add/model, conflict checks, and boot failure rollback', async () => {
  await withHub(async ({ dataDir, hub }) => {
    const repoDir = join(dataDir, 'git-repo');
    initGitRepo(repoDir);

    const added = await hub.handleAction({
      action: 'add',
      title: 'HeteroTeam',
      repoRoot: repoDir,
      tasks: [
        { name: 'scout', thinking: 'low', brief: 'REPORT_ENV' },
        { name: 'architect', thinking: 'high', brief: 'REPORT_ENV' },
        { name: 'editor', thinking: 'medium', workspace: 'share', brief: 'REPORT_ENV' },
      ],
    });
    assert.equal(added.workers.length, 3);
    assert.equal(added.workers[0].name, 'scout');
    assert.equal(added.workers[0].model, 'default:low');
    assert.equal(added.workers[1].name, 'architect');
    assert.equal(added.workers[1].model, 'default:high');
    assert.equal(added.workers[2].name, 'editor');
    assert.equal(added.workers[2].model, 'default:medium');
    assert.equal(added.workers[2].workspace, 'share');

    const settled = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    assert.equal(settled.reason, 'all_idle');
    assert.ok(settled.new_messages.some((m) => m.agent === 'scout' && m.text.includes('thinking=low')));
    assert.ok(settled.new_messages.some((m) => m.agent === 'architect' && m.text.includes('thinking=high')));

    // In-place thinking upgrade via action="model" without repeating base model.
    const upgraded = await hub.handleAction({
      action: 'model',
      name: 'scout',
      thinking: 'high',
      reason: 'escalated complexity',
    });
    assert.equal(upgraded.model, 'default:high');
    const afterUpgrade = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    assert.ok(afterUpgrade.new_messages.some((m) => m.agent === 'scout' && m.text.includes('thinking=high')));

    // Conflicting explicit model suffix and thinking throws cleanly.
    await assert.rejects(
      hub.handleAction({
        action: 'add',
        name: 'conflict',
        model: 'acme/coder-pro:low',
        thinking: 'high',
        brief: 'IDLE_ONLY',
      }),
      /Conflicting thinking levels/,
    );

    // Partial batch boot failure rolls back started siblings so no orphan remains.
    await assert.rejects(
      hub.handleAction({
        action: 'add',
        tasks: [
          { name: 'ok-sibling', thinking: 'low', brief: 'IDLE_ONLY' },
          { name: 'failboot', thinking: 'low', brief: 'IDLE_ONLY' },
        ],
      }),
      /exited|simulated boot failure|Worker/,
    );
    const names = hub.getStatus().members.map((m) => m.name);
    assert.equal(names.includes('ok-sibling'), false);
    assert.equal(names.includes('failboot'), false);
  });
});

test('swarm_wait mode="all_idle" wakes immediately on @coordinator [BLOCKED] and validates wait_for', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({
      action: 'add',
      title: 'BlockedWake',
      repoRoot: dataDir,
      tasks: [
        { name: 'long-runner', brief: 'HANG_SILENTLY' },
        { name: 'blocker', brief: 'POST_BLOCKED_EARLY' },
      ],
    });

    const res = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    assert.equal(res.reason, 'blocked');
    assert.equal(res.timed_out, false);
    assert.ok(res.new_messages.some((m) => m.agent === 'blocker' && m.text.includes('[BLOCKED]')));

    // Unknown wait_for member throws immediately instead of hanging.
    await assert.rejects(
      hub.waitForEvent({ mode: 'all_idle', waitFor: ['nonexistent'], timeoutSeconds: 5 }),
      /Unknown worker\(s\) in wait_for/,
    );

    // Killed member in wait_for settles immediately instead of timing out.
    await hub.handleAction({ action: 'kill', name: 'blocker' });
    const killedWait = await hub.waitForEvent({ mode: 'all_idle', waitFor: ['blocker'], timeoutSeconds: 5 });
    assert.equal(killedWait.reason, 'all_idle');
    assert.equal(killedWait.timed_out, false);
  });
});

test('Multi-session isolation: session_id isolates same-repo swarms, blocks ambiguous calls, and lists all swarms', async () => {
  await withHub(async ({ dataDir, hub }) => {
    // Two sessions working on the exact same repo_root stay strictly isolated via session_id.
    const wA = await hub.handleAction({
      action: 'add',
      sessionId: 'conv-alpha',
      title: 'Session A',
      repoRoot: dataDir,
      name: 'wa',
      brief: 'SETTLE_AFTER_DELAY',
    });
    const wB = await hub.handleAction({
      action: 'add',
      sessionId: 'conv-beta',
      title: 'Session B',
      repoRoot: dataDir,
      name: 'wb',
      brief: 'IDLE_ONLY',
    });

    assert.notEqual(wA.swarm_id, wB.swarm_id);

    // Waiting via session_id wakes only for that session's own swarm.
    const [waitA, waitB] = await Promise.all([
      hub.waitForEvent({ sessionId: 'conv-alpha', mode: 'all_idle', timeoutSeconds: 5 }),
      hub.waitForEvent({ sessionId: 'conv-beta', mode: 'all_idle', timeoutSeconds: 5 }),
    ]);
    assert.equal(waitA.swarm_id, wA.swarm_id);
    assert.equal(waitB.swarm_id, wB.swarm_id);
    assert.ok(waitA.new_messages.some((m) => m.agent === 'wa'));
    assert.ok(!waitA.new_messages.some((m) => m.agent === 'wb'));

    // Explicit swarm_id reads/posts must NOT flip activeSwarmId across sessions.
    const activeBefore = hub.activeSwarmId;
    const statusA = hub.getStatus({ swarmId: wA.swarm_id });
    assert.equal(statusA.swarm_id, wA.swarm_id);
    assert.equal(statusA.owner_session, 'conv-alpha');
    assert.equal(hub.activeSwarmId, activeBefore);

    // When 2+ active swarms exist, omitting both swarm_id and session_id fails fast instead of hijacking.
    assert.throws(() => hub.getStatus(), /Ambiguous swarm target/);
    await assert.rejects(
      hub.postMessage({ agent: 'coordinator', text: '@all hello' }),
      /Ambiguous swarm target/,
    );
    await assert.rejects(
      hub.handleAction({ action: 'kill', all: true }),
      /Ambiguous swarm target/,
    );
    await assert.rejects(
      hub.handleAction({ action: 'add', name: 'orphan', brief: 'IDLE_ONLY' }),
      /Ambiguous swarm target/,
    );

    // action="status" with all=true lists every concurrent swarm and aggregate worker counts.
    const overview = await hub.handleAction({ action: 'status', all: true });
    assert.equal(overview.swarms.length, 2);
    assert.equal(overview.total_active_workers, 2);
    assert.deepEqual(
      overview.swarms.map((s) => s.swarm_id).sort(),
      [wA.swarm_id, wB.swarm_id].sort(),
    );

    // A third session without session_id passing a new title starts a fresh swarm instead of hijacking.
    const wC = await hub.handleAction({
      action: 'add',
      title: 'Session C',
      repoRoot: dataDir,
      name: 'wc',
      brief: 'IDLE_ONLY',
    });
    assert.notEqual(wC.swarm_id, wA.swarm_id);
    assert.notEqual(wC.swarm_id, wB.swarm_id);

    // Killing all in Session B affects ONLY Session B, leaving Session A and C untouched.
    const killedB = await hub.handleAction({ action: 'kill', sessionId: 'conv-beta', all: true });
    assert.equal(killedB.swarm_id, wB.swarm_id);
    assert.equal(hub.getStatus({ sessionId: 'conv-alpha' }).members.find((m) => m.name === 'wa').status, 'waiting');
    assert.equal(hub.getStatus({ swarmId: wC.swarm_id }).members.find((m) => m.name === 'wc').status, 'waiting');

    // Clean up Session A and C; once only 1 active swarm remains, omitted target works again.
    await hub.handleAction({ action: 'kill', sessionId: 'conv-alpha', all: true });
    const remaining = hub.getStatus();
    assert.equal(remaining.swarm_id, wC.swarm_id);
  });
});

test('Multi-session without session_id: distinct inline title on same repo creates a fresh swarm', async () => {
  await withHub(async ({ dataDir, hub }) => {
    const w1 = await hub.handleAction({
      action: 'add',
      title: 'Feature Auth',
      repoRoot: dataDir,
      name: 'auth-w',
      brief: 'IDLE_ONLY',
    });
    const w2 = await hub.handleAction({
      action: 'add',
      title: 'Feature Billing',
      repoRoot: dataDir,
      name: 'bill-w',
      brief: 'IDLE_ONLY',
    });
    assert.notEqual(w1.swarm_id, w2.swarm_id);
    assert.equal(hub.getStatus({ swarmId: w1.swarm_id }).members.some((m) => m.name === 'bill-w'), false);
    assert.equal(hub.getStatus({ swarmId: w2.swarm_id }).members.some((m) => m.name === 'auth-w'), false);
  });
});

test('killWorker and switchModel reject non-owner/outsider requests with a clear permission error', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'add', name: 'owner', brief: 'IDLE_ONLY', repoRoot: dataDir });
    await hub.handleAction({ requester: 'owner', action: 'add', name: 'helper', brief: 'IDLE_ONLY' });
    await hub.handleAction({ action: 'add', name: 'outsider', brief: 'IDLE_ONLY' });

    await assert.rejects(
      hub.handleAction({ requester: 'outsider', action: 'kill', name: 'helper' }),
      /Permission denied/,
    );
    await assert.rejects(
      hub.handleAction({ requester: 'outsider', action: 'model', name: 'helper', model: 'openai/gpt-5' }),
      /Permission denied/,
    );
    assert.equal(hub.getStatus().members.find((m) => m.name === 'helper').status, 'waiting');

    // The parent (owner) that added it may still kill it.
    await hub.handleAction({ requester: 'owner', action: 'kill', name: 'helper' });
    assert.equal(hub.getStatus().members.find((m) => m.name === 'helper').status, 'killed');
  });
});

test('SwarmHub defaults PI_SWARM_MAX_WORKERS to 128 and PI_SWARM_MAX_CONCURRENT_TURNS to 16', async () => {
  const prevMaxWorkers = process.env.PI_SWARM_MAX_WORKERS;
  const prevMaxTurns = process.env.PI_SWARM_MAX_CONCURRENT_TURNS;
  delete process.env.PI_SWARM_MAX_WORKERS;
  delete process.env.PI_SWARM_MAX_CONCURRENT_TURNS;
  try {
    await withHub(async ({ hub }) => {
      assert.equal(hub.maxWorkers, 128);
      assert.equal(hub.maxConcurrentTurns, 16);
    });
  } finally {
    if (prevMaxWorkers === undefined) delete process.env.PI_SWARM_MAX_WORKERS;
    else process.env.PI_SWARM_MAX_WORKERS = prevMaxWorkers;
    if (prevMaxTurns === undefined) delete process.env.PI_SWARM_MAX_CONCURRENT_TURNS;
    else process.env.PI_SWARM_MAX_CONCURRENT_TURNS = prevMaxTurns;
  }
});

test('addWorker rejects a request that would exceed PI_SWARM_MAX_WORKERS, even starting from zero active workers', async () => {
  await withHub(async ({ dataDir, hub }) => {
    hub.maxWorkers = 2;

    await hub.handleAction({ action: 'add', name: 'w1', brief: 'IDLE_ONLY', repoRoot: dataDir });
    await hub.handleAction({ action: 'add', name: 'w2', brief: 'IDLE_ONLY' });

    await assert.rejects(
      hub.handleAction({ action: 'add', name: 'w3', brief: 'IDLE_ONLY' }),
      /PI_SWARM_MAX_WORKERS cap of 2/,
    );
    assert.equal(hub.getStatus().members.some((m) => m.name === 'w3'), false);

    await hub.handleAction({ action: 'kill', name: 'w1' });
    await hub.handleAction({ action: 'kill', name: 'w2' });

    // A single batch request that alone exceeds the cap is rejected even though active=0.
    await assert.rejects(
      hub.handleAction({ action: 'add', name: 'batch', brief: 'IDLE_ONLY', n: 3 }),
      /PI_SWARM_MAX_WORKERS cap of 2/,
    );
    assert.equal(hub.getStatus().members.some((m) => m.name.startsWith('batch-')), false);
  });
});

test('PI_SWARM_MAX_CONCURRENT_TURNS caps peak_concurrent_turns and every dispatched turn still completes', async () => {
  await withHub(async ({ dataDir, hub }) => {
    hub.maxConcurrentTurns = 2;

    await hub.handleAction({ action: 'add', name: 'batch', brief: 'IDLE_ONLY', n: 5, repoRoot: dataDir });
    await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });

    const status = hub.getStatus();
    assert.equal(status.metrics.turns_completed, 5, 'all 5 initial wakes complete despite the concurrency cap');
    assert.equal(status.metrics.turns_failed, 0);
    assert.ok(
      status.metrics.peak_concurrent_turns <= 2,
      `peak_concurrent_turns (${status.metrics.peak_concurrent_turns}) must never exceed the PI_SWARM_MAX_CONCURRENT_TURNS cap of 2`,
    );
    assert.ok(status.metrics.peak_concurrent_turns >= 1);
  });
});

// ---------------------------------------------------------------------------
// 300s single-attempt timeout + zero-retry contract (shrunk to 250ms for tests).
// ---------------------------------------------------------------------------
const FAST_TIMEOUTS = { requestTimeoutMs: 250, abortGraceMs: 150 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cancelNotices(hub, name) {
  return hub
    .readBoard({ sinceSeq: 0 })
    .messages.filter((m) => m.text.includes('[SYSTEM]') && m.text.includes(`@${name} cancelled`));
}

function memberStatus(hub, name) {
  return hub.getStatus().members.find((m) => m.name === name)?.status;
}

async function expectCancelled(hub, dataDir, name, directive, { expectStatus, maxMs }) {
  await hub.handleAction({ action: 'add', name, brief: directive, repoRoot: dataDir });
  const t0 = Date.now();
  const res = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
  const elapsed = Date.now() - t0;
  assert.ok(res, 'swarm_wait returned');
  assert.ok(elapsed < maxMs, `swarm_wait should wake promptly (took ${elapsed}ms)`);

  // Let any (forbidden) retry or duplicate notice surface before asserting.
  await sleep(600);
  assert.equal(cancelNotices(hub, name).length, 1, 'exactly one [SYSTEM] cancelled notice');
  assert.equal(memberStatus(hub, name), expectStatus);
  const bootPrompts = hub.readBoard({ sinceSeq: 0 }).messages.filter((m) => m.text.includes(directive));
  assert.equal(bootPrompts.length, 1, 'no replay of the assignment');
}

test('Timeout: MOCK_HANG_SILENTLY is aborted once, single notice, no retry, swarm_wait wakes', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await expectCancelled(hub, dataDir, 'hang', 'MOCK_HANG_SILENTLY', { expectStatus: 'waiting', maxMs: 2000 });
  }, FAST_TIMEOUTS);
});

test('Timeout: MOCK_HANG_THINKING is aborted even with streaming message_update keepalives', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await expectCancelled(hub, dataDir, 'think', 'MOCK_HANG_THINKING', { expectStatus: 'waiting', maxMs: 2000 });
  }, FAST_TIMEOUTS);
});

test('Zero retry: MOCK_TRIGGER_AUTO_RETRY is aborted immediately with a single notice', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await expectCancelled(hub, dataDir, 'retry', 'MOCK_TRIGGER_AUTO_RETRY', { expectStatus: 'waiting', maxMs: 1500 });
  }, FAST_TIMEOUTS);
});

test('Abort ignored: MOCK_IGNORE_ABORT is force-killed after grace, stopped, swarm_wait wakes', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await expectCancelled(hub, dataDir, 'stubborn', 'MOCK_IGNORE_ABORT', { expectStatus: 'stopped', maxMs: 3000 });
  }, FAST_TIMEOUTS);
});

test('Long tool: MOCK_LONG_TOOL pauses the timer during tool execution and finishes normally', async () => {
  await withHub(async ({ dataDir, hub }) => {
    await hub.handleAction({ action: 'add', name: 'tooler', brief: 'MOCK_LONG_TOOL', repoRoot: dataDir });
    const res = await hub.waitForEvent({ mode: 'all_idle', timeoutSeconds: 5 });
    assert.ok(res);
    await sleep(300);
    assert.equal(cancelNotices(hub, 'tooler').length, 0, 'no cancellation for a long-running tool');
    assert.equal(memberStatus(hub, 'tooler'), 'waiting');
  }, FAST_TIMEOUTS);
});

test('Default per-request timeout is 300s to accommodate high-thinking long outputs', () => {
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 300_000);
});

test('Timeout: a request-level RPC timeout on the prompt call restores last_read_seq/last_nudged_seq so the unread message is not lost', async () => {
  // This exercises the catch block around `await worker.prompt(...)` inside #deliverWakePrompt
  // directly: the mock binary below acks startup commands but never acks (or responds to) the
  // 'prompt' RPC itself, forcing PiWorker's own sendCommand timeout (distinct from the
  // longer-running stall watchdog exercised by the MOCK_HANG_SILENTLY tests above).
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-hub-seq-'));
  const neverAckBin = join(dataDir, 'never-ack-pi.mjs');
  writeFileSync(
    neverAckBin,
    [
      '#!/usr/bin/env node',
      "import { StringDecoder } from 'node:string_decoder';",
      "function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n', 'utf8'); }",
      "const decoder = new StringDecoder('utf8');",
      "let buf = '';",
      "process.stdin.on('data', (chunk) => {",
      '  buf += decoder.write(chunk);',
      '  while (true) {',
      "    const nl = buf.indexOf('\\n');",
      '    if (nl === -1) break;',
      '    let line = buf.slice(0, nl);',
      '    buf = buf.slice(nl + 1);',
      "    if (line.endsWith('\\r')) line = line.slice(0, -1);",
      '    if (!line.trim()) continue;',
      '    const cmd = JSON.parse(line);',
      "    if (cmd.type === 'get_state') {",
      "      send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { isStreaming: false, sessionId: 'sess-neverack', sessionFile: null } });",
      "    } else if (cmd.type === 'set_auto_retry') {",
      "      send({ id: cmd.id, type: 'response', command: 'set_auto_retry', success: true });",
      '    }',
      "    // Deliberately never respond to 'prompt' (or anything else), forcing an RPC-level timeout.",
      '  }',
      '});',
      "process.stdin.on('end', () => process.exit(0));",
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  const hub = new SwarmHub({ dataDir, piBinary: neverAckBin, requestTimeoutMs: 200, abortGraceMs: 150 });
  const ipc = new IpcServer(dataDir, hub);
  const socketPath = await ipc.start();
  hub.setSocketPath(socketPath);
  try {
    await hub.handleAction({ action: 'title', title: 'Seq Preservation', repoRoot: dataDir });
    const runtime = hub.swarms.get(hub.activeSwarmId);
    const seqBeforeAdd = runtime.store.headSeq;

    await hub.handleAction({ action: 'add', name: 'hang', brief: 'never acked, must time out', repoRoot: dataDir });

    const member = runtime.store.state.members.hang;
    assert.equal(
      member.last_read_seq,
      seqBeforeAdd,
      'last_read_seq must be restored to its pre-wake value after the prompt RPC itself times out',
    );
    assert.equal(
      member.last_nudged_seq,
      seqBeforeAdd,
      'last_nudged_seq must be restored to its pre-wake value after the prompt RPC itself times out',
    );
    assert.equal(runtime.metrics.turns_timed_out, 1);
    assert.equal(cancelNotices(hub, 'hang').length, 1, 'exactly one cancellation notice for the timed-out prompt RPC');
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
