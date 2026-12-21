/**
 * Multi-node cross-network (SSH + HTTP/TCP IPC + Git sync) integration and unit test suite.
 * Uses test/mock-ssh.mjs and test/mock-pi.mjs with real Git repositories and real HTTP IPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';
import { NodeRegistry, parseNodesEnv } from '../src/nodes.mjs';
import { buildPanelSnapshot } from '../src/panel-state.mjs';
import { createSnapshotCommit } from '../src/workspace.mjs';
import { createStore } from '../ui/src/state/store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PI = join(__dirname, 'mock-pi.mjs');
const MOCK_SSH = join(__dirname, 'mock-ssh.mjs');

chmodSync(MOCK_PI, 0o755);
chmodSync(MOCK_SSH, 0o755);

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createTempGitRepo(prefix = 'pi-swarm-mn-repo-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), '# Sample repo\n', 'utf8');
  writeFileSync(join(dir, 'app.txt'), 'v1\n', 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function makeMockSshNode(id, host, remoteDataDir, extra = {}) {
  return {
    id,
    transport: 'ssh',
    host,
    user: 'ci',
    ssh_bin: MOCK_SSH,
    pi_bin: MOCK_PI,
    data_dir: remoteDataDir,
    max_workers: 4,
    ...extra,
  };
}

function postTcpJson(url, token, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload ?? {});
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(token ? { 'x-pi-swarm-token': token } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. NodeRegistry config, defaults, shorthand parsing, and security guards
// ---------------------------------------------------------------------------

test('NodeRegistry defaults: single local node when unconfigured; local disabled by default when SSH nodes exist', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-nr-'));
  try {
    const localOnly = new NodeRegistry({ dataDir, piBinary: MOCK_PI });
    assert.equal(localOnly.isMultiNode(), false);
    assert.equal(localOnly.getDriver('local').config.enabled, true);

    const multi = new NodeRegistry({
      dataDir,
      piBinary: MOCK_PI,
      nodesConfig: {
        nodes: [
          makeMockSshNode('linux-1', 'linux1.local', join(dataDir, 'r1')),
          makeMockSshNode('linux-2', 'linux2.local', join(dataDir, 'r2')),
        ],
      },
    });
    assert.equal(multi.isMultiNode(), true);
    assert.equal(multi.getDriver('local').config.enabled, false, 'local must default to disabled when remote nodes are configured');
    assert.equal(multi.getDriver('local').config.max_workers, 0);
    assert.equal(multi.getDriver('linux-1').config.enabled, true);
    assert.equal(multi.getDriver('linux-2').config.enabled, true);

    const withLocal = new NodeRegistry({
      dataDir,
      piBinary: MOCK_PI,
      nodesConfig: {
        include_local: true,
        local_max_workers: 2,
        nodes: [makeMockSshNode('linux-1', 'linux1.local', join(dataDir, 'r1'))],
      },
    });
    assert.equal(withLocal.getDriver('local').config.enabled, true);
    assert.equal(withLocal.getDriver('local').config.max_workers, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('NodeRegistry parses PI_SWARM_NODES shorthand, auto-discovers nodes.json, and rejects unsafe inputs', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-nr-parse-'));
  try {
    const parsed = parseNodesEnv('linux-1=ci@192.168.1.101:2222,linux-2=ci@192.168.1.102');
    assert.equal(parsed.nodes.length, 2);
    assert.equal(parsed.nodes[0].id, 'linux-1');
    assert.equal(parsed.nodes[0].user, 'ci');
    assert.equal(parsed.nodes[0].host, '192.168.1.101');
    assert.equal(parsed.nodes[0].port, 2222);
    assert.equal(parsed.nodes[1].port, null, 'omitted port must stay null so ~/.ssh/config Port is respected');

    writeFileSync(
      join(dataDir, 'nodes.json'),
      JSON.stringify({
        policy: 'most_memory',
        nodes: [makeMockSshNode('box-a', 'boxa.local', join(dataDir, 'ra'))],
      }),
      'utf8',
    );
    const autoReg = new NodeRegistry({ dataDir, piBinary: MOCK_PI });
    assert.equal(autoReg.isMultiNode(), true);
    assert.equal(autoReg.policy, 'most_memory');
    assert.ok(autoReg.getDriver('box-a'));

    // Security rejections: option-injecting host, reserved id, path traversal id, bad env key.
    assert.throws(
      () =>
        new NodeRegistry({
          dataDir,
          nodesConfig: { nodes: [{ id: 'evil', transport: 'ssh', host: '-oProxyCommand=id' }] },
        }),
      /Invalid host/i,
    );
    assert.throws(
      () =>
        new NodeRegistry({
          dataDir,
          nodesConfig: { nodes: [{ id: 'auto', transport: 'ssh', host: '10.0.0.1' }] },
        }),
      /reserved/i,
    );
    assert.throws(
      () =>
        new NodeRegistry({
          dataDir,
          nodesConfig: { nodes: [{ id: '../escape', transport: 'ssh', host: '10.0.0.1' }] },
        }),
      /Invalid node id/i,
    );
    assert.throws(
      () =>
        new NodeRegistry({
          dataDir,
          nodesConfig: { nodes: [{ id: 'n1', transport: 'ssh', host: '10.0.0.1', env: { 'BAD=KEY': '1' } }] },
        }),
      /Invalid env variable/i,
    );
    assert.throws(
      () =>
        new NodeRegistry({
          dataDir,
          nodesConfig: { nodes: [{ id: 'n1', transport: 'ssh', host: '10.0.0.1', reverse_forwards: ['bad spec'] }] },
        }),
      /Invalid reverse_forwards/i,
    );
    const validFwd = new NodeRegistry({
      dataDir,
      nodesConfig: {
        nodes: [{ id: 'n1', transport: 'ssh', host: '10.0.0.1', reverse_forwards: ['127.0.0.1:8080:127.0.0.1:8080'] }],
      },
    });
    assert.deepEqual(validFwd.getDriver('n1').config.reverse_forwards, ['127.0.0.1:8080:127.0.0.1:8080']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Dual-mode IPC HTTP TCP server auth and endpoint routing
// ---------------------------------------------------------------------------

test('IpcServer TCP listener authenticates worker tokens and routes /read while local UDS stays active', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-ipc-tcp-'));
  const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI });
  const ipc = new IpcServer(dataDir, hub);
  try {
    await ipc.start();
    hub.setIpcServer(ipc);
    const tcp = await ipc.ensureTcpServer({ host: '127.0.0.1', port: 0 });
    assert.match(tcp.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const noAuth = await postTcpJson(`${tcp.url}/read`, null, {});
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.ok, false);

    const badAuth = await postTcpJson(`${tcp.url}/read`, 'wrong-token', {});
    assert.equal(badAuth.status, 401);

    await hub.handleAction({ action: 'title', title: 'TCP Auth Test', repoRoot: dataDir });
    const w = await hub.handleAction({ action: 'add', name: 'localw', brief: 'IDLE_ONLY' });
    const [token] = [...hub.tokens.keys()];
    assert.ok(token);

    const okRes = await postTcpJson(`${tcp.url}/read`, token, { since_seq: 0 });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.data.swarm_id, w.swarm_id);
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. End-to-end 2-node SSH cluster: load balancing, remote models, P2P IPC, panel snapshot
// ---------------------------------------------------------------------------

test('2-node SSH cluster offloads 100% of workers off Mac, balances load, stages extension, and runs P2P board messaging', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-mn-e2e-'));
  const dataDir = join(root, 'hub-data');
  const remote1 = join(root, 'remote-linux-1');
  const remote2 = join(root, 'remote-linux-2');
  const repoDir = createTempGitRepo();

  const hub = new SwarmHub({
    dataDir,
    piBinary: MOCK_PI,
    nodesConfig: {
      policy: 'least_loaded',
      nodes: [
        makeMockSshNode('linux-1', 'mem16g-1.local', remote1, { max_workers: 4, tags: ['linux'] }),
        makeMockSshNode('linux-2', 'mem16g-2.local', remote2, { max_workers: 4, tags: ['linux', 'gpu'] }),
      ],
    },
  });
  const ipc = new IpcServer(dataDir, hub);

  try {
    await ipc.start();
    hub.setIpcServer(ipc);

    // 1. action="nodes" probes both remote nodes and shows local disabled.
    const nodesInfo = await hub.handleAction({ action: 'nodes' });
    assert.equal(nodesInfo.multi_node, true);
    assert.equal(nodesInfo.policy, 'least_loaded');
    const localNode = nodesInfo.nodes.find((n) => n.id === 'local');
    const n1 = nodesInfo.nodes.find((n) => n.id === 'linux-1');
    const n2 = nodesInfo.nodes.find((n) => n.id === 'linux-2');
    assert.equal(localNode.status, 'disabled');
    assert.equal(n1.status, 'online');
    assert.equal(n1.mem_total_mb, 16384);
    assert.equal(n2.status, 'online');

    // 2. action="models" works automatically via a remote node even though local is disabled.
    const models = await hub.handleAction({ action: 'models' });
    assert.ok(models.node === 'linux-1' || models.node === 'linux-2');
    assert.match(models.raw, /acme/);

    // 3. Batch spawn 4 workers -> balanced 2 on linux-1 and 2 on linux-2, 0 on local.
    const batch = await hub.handleAction({
      action: 'add',
      title: 'Two-Node Cluster',
      repoRoot: repoDir,
      name: 'w',
      workspace: 'share',
      tasks: ['REPORT_ENV slice-1', 'REPORT_ENV slice-2', 'REPORT_ENV slice-3', 'REPORT_ENV slice-4'],
    });
    assert.equal(batch.workers.length, 4);
    const byNode = new Map();
    for (const w of batch.workers) {
      assert.notEqual(w.node, 'local');
      byNode.set(w.node, (byNode.get(w.node) || 0) + 1);
    }
    assert.equal(byNode.get('linux-1'), 2, 'least_loaded must place 2 workers on linux-1');
    assert.equal(byNode.get('linux-2'), 2, 'least_loaded must place 2 workers on linux-2');

    // Verify all 4 remote workers communicated back over HTTP TCP IPC via the reverse tunnel!
    const waited = await hub.waitForEvent({ swarmId: batch.swarm_id, mode: 'all_idle', timeoutSeconds: 10 });
    assert.equal(waited.reason, 'all_idle');
    const envPosts = waited.new_messages.filter((m) => m.text.includes('ENV name=w-'));
    assert.equal(envPosts.length, 4, 'All 4 remote SSH workers must post back to the Hub board');

    // Verify cross-host P2P @mention wakeup: alpha on linux-1 wakes beta on linux-2!
    await hub.handleAction({
      action: 'add',
      swarmId: batch.swarm_id,
      tasks: [
        { name: 'beta', node: 'linux-2', brief: 'IDLE_ONLY stand by for peer question' },
        { name: 'alpha', node: 'linux-1', brief: 'ASK_BETA_THEN_REPORT' },
      ],
    });
    const p2pWait = await hub.waitForEvent({ swarmId: batch.swarm_id, mode: 'auto', timeoutSeconds: 10 });
    assert.ok(
      p2pWait.new_messages.some((m) => m.agent === 'alpha' && m.text.includes('Final combined answer: 42')),
      'Cross-node P2P wakeup (linux-1 -> linux-2 -> linux-1 -> coordinator) must complete cleanly',
    );

    // Verify worker-extension.ts was auto-staged into both remote extension caches.
    const extDir1 = join(remote1, 'extensions');
    const extDir2 = join(remote2, 'extensions');
    assert.ok(existsSync(extDir1) && existsSync(extDir2));

    // Verify status and panel snapshot include member.node and cluster nodes[].
    const status = await hub.handleAction({ action: 'status', swarmId: batch.swarm_id });
    assert.equal(status.nodes.length, 3);
    assert.equal(status.nodes.find((n) => n.id === 'linux-1').active_workers, 3);
    assert.equal(status.nodes.find((n) => n.id === 'linux-2').active_workers, 3);

    const snap = buildPanelSnapshot(hub, { swarmId: batch.swarm_id });
    assert.ok(Array.isArray(snap.nodes) && snap.nodes.length === 3);
    assert.ok(snap.members.filter((m) => m.name !== 'coordinator').every((m) => m.node === 'linux-1' || m.node === 'linux-2'));

    // Verify tag-based targeting (@gpu -> linux-2).
    const gpuWorker = await hub.handleAction({
      action: 'add',
      swarmId: batch.swarm_id,
      name: 'trainer',
      node: '@gpu',
      brief: 'IDLE_ONLY',
    });
    assert.equal(gpuWorker.node, 'linux-2');
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Multi-endpoint LAN -> FRP automatic failover & most_memory scheduling
// ---------------------------------------------------------------------------

test('SSH driver auto-fails over from unreachable LAN endpoint to FRP endpoint, and most_memory picks higher-RAM node', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-mn-failover-'));
  const dataDir = join(root, 'hub-data');
  const remoteA = join(root, 'remote-a');
  const remoteB = join(root, 'remote-b');
  const repoDir = createTempGitRepo();

  const hub = new SwarmHub({
    dataDir,
    piBinary: MOCK_PI,
    nodesConfig: {
      policy: 'most_memory',
      nodes: [
        {
          id: 'box-small',
          transport: 'ssh',
          host: 'mem8g.local',
          user: 'ci',
          ssh_bin: MOCK_SSH,
          pi_bin: MOCK_PI,
          data_dir: remoteA,
          max_workers: 4,
        },
        {
          id: 'box-big',
          transport: 'ssh',
          endpoints: [
            { host: 'fail-lan.local', user: 'ci', label: 'lan', connect_timeout: 2 },
            { host: 'mem32g-frp.local', user: 'ci', port: 6022, label: 'frp', connect_timeout: 5 },
          ],
          ssh_bin: MOCK_SSH,
          pi_bin: MOCK_PI,
          data_dir: remoteB,
          max_workers: 4,
        },
      ],
    },
  });
  const ipc = new IpcServer(dataDir, hub);

  try {
    await ipc.start();
    hub.setIpcServer(ipc);

    const probed = await hub.handleAction({ action: 'nodes' });
    const big = probed.nodes.find((n) => n.id === 'box-big');
    const small = probed.nodes.find((n) => n.id === 'box-small');
    assert.equal(big.status, 'online');
    assert.equal(big.active_endpoint, 'frp', 'Should fail over from unreachable lan to frp endpoint');
    assert.equal(big.mem_available_mb > small.mem_available_mb, true);

    const w = await hub.handleAction({
      action: 'add',
      title: 'Memory Policy Test',
      repoRoot: repoDir,
      name: 'heavy',
      brief: 'REPORT_ENV',
    });
    assert.equal(w.node, 'box-big', 'most_memory policy must pick box-big (32G) over box-small (8G)');

    const waited = await hub.waitForEvent({ swarmId: w.swarm_id, mode: 'all_idle', timeoutSeconds: 10 });
    assert.ok(waited.new_messages.some((m) => m.agent === 'heavy' && m.text.includes('ENV name=heavy')));
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Lossless dirty-tree snapshot push, remote edits, sync back, pre-kill auto-fetch, and repo_map
// ---------------------------------------------------------------------------

test('Git dirty-tree snapshot pushes uncommitted edits without touching local index, and sync/kill fetch remote commits back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-mn-git-'));
  const dataDir = join(root, 'hub-data');
  const remote1 = join(root, 'remote-1');
  const mappedRemoteDir = join(root, 'mapped-dir');
  mkdirSync(mappedRemoteDir, { recursive: true });
  writeFileSync(join(mappedRemoteDir, 'mapped.txt'), 'from mapped dir\n', 'utf8');

  const repoDir = createTempGitRepo();
  // Create both an uncommitted tracked modification and a new untracked file locally.
  writeFileSync(join(repoDir, 'app.txt'), 'v2-uncommitted\n', 'utf8');
  writeFileSync(join(repoDir, 'draft.txt'), 'untracked-local-draft\n', 'utf8');
  const statusBefore = git(repoDir, ['status', '--porcelain']);
  const headBefore = git(repoDir, ['rev-parse', 'HEAD']);

  // Also test createSnapshotCommit directly with syncDirty="reject".
  await assert.rejects(() => createSnapshotCommit(repoDir, { syncDirty: 'reject' }), /uncommitted changes/i);

  const hub = new SwarmHub({
    dataDir,
    piBinary: MOCK_PI,
    nodesConfig: {
      sync_dirty: 'snapshot',
      nodes: [
        makeMockSshNode('linux-1', 'gitnode.local', remote1, {
          max_workers: 6,
          repo_map: { [join(root, 'nongit-local')]: mappedRemoteDir },
        }),
      ],
    },
  });
  const ipc = new IpcServer(dataDir, hub);

  try {
    await ipc.start();
    hub.setIpcServer(ipc);

    // 1. Spawn a `share` worker on linux-1 -> should receive uncommitted app.txt & draft.txt!
    const shareW = await hub.handleAction({
      action: 'add',
      title: 'Git Sync Flow',
      repoRoot: repoDir,
      name: 'editor',
      workspace: 'share',
      brief: 'IDLE_ONLY',
    });
    assert.equal(shareW.dirty_snapshot, true);
    assert.equal(readFileSync(join(shareW.cwd, 'app.txt'), 'utf8'), 'v2-uncommitted\n');
    assert.equal(readFileSync(join(shareW.cwd, 'draft.txt'), 'utf8'), 'untracked-local-draft\n');

    // Local working tree & index must be completely untouched!
    assert.equal(git(repoDir, ['status', '--porcelain']), statusBefore);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), headBefore);

    // 2. Simulate the remote worker committing code + leaving one untracked temp file.
    writeFileSync(join(shareW.cwd, 'feature.txt'), 'built on linux-1\n', 'utf8');
    git(shareW.cwd, ['add', 'feature.txt']);
    git(shareW.cwd, ['commit', '-m', 'add feature on remote linux-1']);
    writeFileSync(join(shareW.cwd, 'scratch.tmp'), 'uncommitted note\n', 'utf8');

    // 3. Call swarm(action="sync") -> fetches remote branch into local repo and warns about dirty file.
    const syncRes = await hub.handleAction({ action: 'sync', swarmId: shareW.swarm_id, name: 'editor' });
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.branch, shareW.branch);
    assert.equal(syncRes.commits_ahead, 1);
    assert.ok(syncRes.dirty_files.some((f) => f.includes('scratch.tmp')));
    assert.match(syncRes.warning || '', /uncommitted/i);
    assert.equal(git(repoDir, ['show', `${shareW.branch}:feature.txt`]), 'built on linux-1');

    // 4. Spawn a `branch` (isolated clone) worker, commit on it, then kill -> kill must auto-fetch before deleting remote clone!
    const branchW = await hub.handleAction({
      action: 'add',
      swarmId: shareW.swarm_id,
      name: 'cloner',
      workspace: 'branch',
      brief: 'IDLE_ONLY',
    });
    writeFileSync(join(branchW.cwd, 'cloned-work.txt'), 'from isolated remote clone\n', 'utf8');
    git(branchW.cwd, ['add', 'cloned-work.txt']);
    git(branchW.cwd, ['commit', '-m', 'commit in isolated clone']);

    const killRes = await hub.handleAction({ action: 'kill', swarmId: shareW.swarm_id, name: 'cloner' });
    assert.equal(killRes.status, 'killed');
    assert.equal(killRes.workspace_removed, true);
    assert.equal(killRes.sync?.synced, true);
    assert.equal(existsSync(branchW.cwd), false, 'Remote clone workspace must be removed on kill');
    assert.equal(git(repoDir, ['show', `${branchW.branch}:cloned-work.txt`]), 'from isolated remote clone');

    // 5. Non-Git directory mapped via repo_map works cleanly in inherit mode.
    const nonGitLocal = join(root, 'nongit-local');
    mkdirSync(nonGitLocal, { recursive: true });
    const mappedW = await hub.handleAction({
      action: 'add',
      title: 'Mapped Non-Git',
      repoRoot: nonGitLocal,
      fresh: true,
      name: 'reader',
      workspace: 'inherit',
      brief: 'IDLE_ONLY',
    });
    assert.equal(mappedW.cwd, mappedRemoteDir);
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Cross-node session fork & remote PID cleanup on force-kill
// ---------------------------------------------------------------------------

test('Cross-node session fork transfers session file between Linux nodes and kill cleans up hung remote worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-mn-fork-'));
  const dataDir = join(root, 'hub-data');
  const remote1 = join(root, 'remote-1');
  const remote2 = join(root, 'remote-2');
  const repoDir = createTempGitRepo();

  const hub = new SwarmHub({
    dataDir,
    piBinary: MOCK_PI,
    requestTimeoutMs: 400,
    abortGraceMs: 150,
    nodesConfig: {
      nodes: [
        makeMockSshNode('linux-1', 'n1.local', remote1, { max_workers: 4 }),
        makeMockSshNode('linux-2', 'n2.local', remote2, { max_workers: 4 }),
      ],
    },
  });
  const ipc = new IpcServer(dataDir, hub);

  try {
    await ipc.start();
    hub.setIpcServer(ipc);

    const w1 = await hub.handleAction({
      action: 'add',
      title: 'Cross-Node Fork',
      repoRoot: repoDir,
      name: 'origin',
      node: 'linux-1',
      brief: 'IDLE_ONLY',
    });
    await hub.waitForEvent({ swarmId: w1.swarm_id, mode: 'all_idle', timeoutSeconds: 5 });

    // Fork `origin` (on linux-1) explicitly onto `linux-2`.
    const w2 = await hub.handleAction({
      action: 'add',
      swarmId: w1.swarm_id,
      name: 'forked',
      node: 'linux-2',
      fork: 'origin',
      brief: 'IDLE_ONLY',
    });
    assert.equal(w2.node, 'linux-2');
    const stagedFork = join(remote2, 'swarms', w1.swarm_id, 'sessions', '_fork-forked.jsonl');
    assert.ok(existsSync(stagedFork), 'Cross-node fork must stage source session file onto target remote node');

    // Hung worker ignoring abort on remote node gets force-killed cleanly via remote PID tracking.
    const hung = await hub.handleAction({
      action: 'add',
      swarmId: w1.swarm_id,
      name: 'hung',
      node: 'linux-1',
      brief: 'MOCK_IGNORE_ABORT',
    });
    const waited = await hub.waitForEvent({ swarmId: w1.swarm_id, mode: 'all_idle', timeoutSeconds: 10 });
    assert.equal(waited.reason, 'system_notice');
    assert.ok(waited.new_messages.some((m) => m.text.includes('cancelled')));
    const statusAfter = await hub.handleAction({ action: 'status', swarmId: w1.swarm_id });
    assert.equal(statusAfter.members.find((m) => m.name === hung.name).status, 'stopped');
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Panel UI store normalizes multi-node snapshots and worker node fields', () => {
  const store = createStore();
  store.applySnapshot({
    has_swarm: true,
    active_swarm_id: 'sw-mn-1',
    swarms: [{ swarm_id: 'sw-mn-1', title: 'Cluster', active: true }],
    swarm: { swarm_id: 'sw-mn-1', title: 'Cluster', repo_root: '/repo', default_model: '', head_seq: 1 },
    nodes: [
      { id: 'linux-1', transport: 'ssh', host: '10.0.0.11', active_endpoint: 'lan', status: 'online', enabled: true, active_workers: 2, max_workers: 8, mem_available_mb: 16384 },
      { id: 'linux-2', transport: 'ssh', host: 'frp.example.com', active_endpoint: 'frp', status: 'online', enabled: true, active_workers: 1, max_workers: 8, mem_available_mb: 24576 },
    ],
    members: [
      { name: 'coordinator', node: 'local', status: 'waiting' },
      { name: 'alpha', node: 'linux-1', status: 'working', workspace: 'share' },
    ],
    counts: { active: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
    messages: [{ seq: 1, agent: 'coordinator', text: '@alpha go', time: '2026-01-01T00:00:00Z', mentions: ['alpha'], all: false }],
    head_seq: 1,
    delta: false,
  });
  const state = store.getState();
  assert.equal(state.nodes.length, 2);
  assert.equal(state.nodes[1].active_endpoint, 'frp');
  assert.equal(state.members.find((m) => m.name === 'alpha').node, 'linux-1');
});

