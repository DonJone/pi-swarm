/**
 * 52-agent 3-tier scale/stress test (Milestone 3, ui/CONTRACT.md + hub.mjs scaling guards).
 *
 * Spawns a 4 Chiefs + 12 Leads + 36 Specialists = 52-worker hierarchy against a real
 * SwarmHub + IpcServer using the deterministic mock pi binary (test/mock-pi.mjs), with
 * PI_SWARM_MAX_WORKERS=64, PI_SWARM_SPAWN_CONCURRENCY=8, PI_SWARM_MAX_CONCURRENT_TURNS=4.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';
import { SNAPSHOT_MAX_BYTES, buildPanelSnapshot } from '../src/panel-state.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PI = join(__dirname, 'mock-pi.mjs');
chmodSync(MOCK_PI, 0o755);

const COORDINATOR = 'coordinator';
const N_CHIEFS = 4;
const LEADS_PER_CHIEF = 3;
const SPECIALISTS_PER_LEAD = 3;
const TOTAL_WORKERS = N_CHIEFS + N_CHIEFS * LEADS_PER_CHIEF + N_CHIEFS * LEADS_PER_CHIEF * SPECIALISTS_PER_LEAD; // 52

async function withScaleHub(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-scale52-'));
  const savedEnv = {
    PI_SWARM_MAX_WORKERS: process.env.PI_SWARM_MAX_WORKERS,
    PI_SWARM_SPAWN_CONCURRENCY: process.env.PI_SWARM_SPAWN_CONCURRENCY,
    PI_SWARM_MAX_CONCURRENT_TURNS: process.env.PI_SWARM_MAX_CONCURRENT_TURNS,
  };
  process.env.PI_SWARM_MAX_WORKERS = '64';
  process.env.PI_SWARM_SPAWN_CONCURRENCY = '8';
  process.env.PI_SWARM_MAX_CONCURRENT_TURNS = '4';
  const hub = new SwarmHub({ dataDir, piBinary: MOCK_PI });
  const ipc = new IpcServer(dataDir, hub);
  const socketPath = await ipc.start();
  hub.setSocketPath(socketPath);
  try {
    await fn({ dataDir, hub });
  } finally {
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Spawn the 52-worker, 3-tier hierarchy: 4 Chiefs under coordinator, 3 Leads per Chief, 3 Specialists per Lead. */
async function spawnHierarchy(hub, dataDir) {
  const chiefNames = Array.from({ length: N_CHIEFS }, (_, i) => `chief${i + 1}`);
  await hub.handleAction({
    action: 'add',
    requester: COORDINATOR,
    repoRoot: dataDir,
    tasks: chiefNames.map((name) => ({ name, brief: `${name}: audit your division and wait.` })),
  });

  const leadNames = [];
  for (const chief of chiefNames) {
    const names = Array.from({ length: LEADS_PER_CHIEF }, (_, i) => `${chief}-lead${i + 1}`);
    leadNames.push(...names);
    await hub.handleAction({
      action: 'add',
      requester: chief,
      tasks: names.map((name) => ({ name, brief: `${name}: audit your area and wait.` })),
    });
  }

  for (const lead of leadNames) {
    const names = Array.from({ length: SPECIALISTS_PER_LEAD }, (_, i) => `${lead}-s${i + 1}`);
    await hub.handleAction({
      action: 'add',
      requester: lead,
      tasks: names.map((name) => ({ name, brief: `${name}: audit and report back.` })),
    });
  }
}

test('52-agent 3-tier hierarchy spawns with accurate parent links and respects turn concurrency', async () => {
  await withScaleHub(async ({ hub, dataDir }) => {
    await spawnHierarchy(hub, dataDir);

    const status = hub.getStatus({});
    const workers = status.members.filter((m) => m.name !== COORDINATOR);
    assert.equal(TOTAL_WORKERS, 52);
    assert.equal(workers.length, TOTAL_WORKERS, `Expected ${TOTAL_WORKERS} workers, got ${workers.length}.`);

    for (const m of workers) {
      assert.notEqual(m.status, 'killed', `${m.name} must not be killed right after boot.`);
      if (/^chief\d+$/.test(m.name)) {
        assert.equal(m.parent, COORDINATOR, `${m.name} must report to coordinator.`);
      } else if (/^chief\d+-lead\d+$/.test(m.name)) {
        const expectedParent = m.name.split('-')[0];
        assert.equal(m.parent, expectedParent, `${m.name} must report to its chief.`);
      } else {
        const expectedParent = m.name.replace(/-s\d+$/, '');
        assert.equal(m.parent, expectedParent, `${m.name} must report to its lead.`);
      }
    }

    assert.ok(
      status.metrics.peak_concurrent_turns <= 4,
      `peak_concurrent_turns must respect PI_SWARM_MAX_CONCURRENT_TURNS=4, got ${status.metrics.peak_concurrent_turns}.`,
    );
  });
});

test('buildPanelSnapshot stays under SNAPSHOT_MAX_BYTES with 52 members and board traffic', async () => {
  await withScaleHub(async ({ hub, dataDir }) => {
    await spawnHierarchy(hub, dataDir);

    for (let i = 0; i < 150; i++) {
      await hub.postMessage({ agent: COORDINATOR, text: `Status update ${i}: all divisions nominal, continue auditing.` });
    }

    const snapshot = buildPanelSnapshot(hub);
    assert.equal(snapshot.members.length, TOTAL_WORKERS + 1, 'Snapshot must include coordinator plus all 52 workers.');
    const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    assert.ok(bytes <= SNAPSHOT_MAX_BYTES, `Snapshot is ${bytes} bytes, must stay under SNAPSHOT_MAX_BYTES (${SNAPSHOT_MAX_BYTES}).`);
  });
});

test('parallel kill(all=true) cleanly terminates all 52 workers', async () => {
  await withScaleHub(async ({ hub, dataDir }) => {
    await spawnHierarchy(hub, dataDir);

    const result = await hub.handleAction({ action: 'kill', requester: COORDINATOR, all: true });
    assert.equal(result.killed_all, true);
    assert.equal(result.killed.length, TOTAL_WORKERS);

    const status = hub.getStatus({});
    const workers = status.members.filter((m) => m.name !== COORDINATOR);
    assert.equal(workers.length, TOTAL_WORKERS);
    for (const m of workers) {
      assert.equal(m.status, 'killed', `${m.name} must be killed.`);
    }
  });
});
