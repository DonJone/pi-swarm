import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_COORDINATOR_MODEL, DEFAULT_MODEL, SwarmStore, listStoredSwarms } from '../src/board-store.mjs';

test('SwarmStore persists board posts, cursors, and reloads cleanly', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-store-'));
  try {
    const store = new SwarmStore(dataDir, 'sw-test-001');
    store.create({ title: 'Test Swarm', repoRoot: dataDir });
    store.addMember('alpha', { workspace: 'inherit' });
    store.addMember('beta', { workspace: 'share' });

    const p1 = store.appendPost('coordinator', '@alpha inspect src');
    const p2 = store.appendPost('alpha', '@beta check API contract');
    const p3 = store.appendPost('beta', '@coordinator all done');

    assert.equal(p1.seq, 1);
    assert.equal(p2.seq, 2);
    assert.equal(p3.seq, 3);
    assert.deepEqual(p1.mentions, ['alpha']);
    assert.deepEqual(p2.mentions, ['beta']);
    assert.deepEqual(p3.mentions, ['coordinator']);

    assert.equal(store.unreadCount('alpha'), 2);
    store.markRead('alpha', 2);
    assert.equal(store.unreadCount('alpha'), 1);

    const reloaded = new SwarmStore(dataDir, 'sw-test-001');
    reloaded.load();
    assert.equal(reloaded.headSeq, 3);
    assert.equal(reloaded.messages.length, 3);
    assert.equal(reloaded.state.members.alpha.last_read_seq, 2);

    const listed = listStoredSwarms(dataDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].swarm_id, 'sw-test-001');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createSwarm defaults: empty DEFAULT_MODEL and "coordinator" coordinator model', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-store-defaults-'));
  try {
    assert.equal(DEFAULT_MODEL, '');
    assert.equal(DEFAULT_COORDINATOR_MODEL, 'coordinator');

    const store = new SwarmStore(dataDir, 'sw-test-002');
    const state = store.create({ title: 'Defaults Swarm', repoRoot: dataDir });
    assert.equal(state.default_model, DEFAULT_MODEL);
    assert.equal(state.members.coordinator.model, DEFAULT_COORDINATOR_MODEL);

    const worker = store.addMember('worker1', { workspace: 'inherit' });
    assert.equal(worker.model, DEFAULT_MODEL);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
