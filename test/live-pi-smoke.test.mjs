import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SwarmHub } from '../src/hub.mjs';
import { IpcServer } from '../src/ipc-server.mjs';

// This test drives a real `pi` CLI process. It is NOT part of `npm test` or
// `npm run test:all`, so CI never needs a real `pi` install or model
// credentials. Run it explicitly with `npm run test:live` (sets
// PI_SWARM_LIVE=1) once the pi CLI is installed and authenticated.
const PI_BIN = process.env.PI_SWARM_PI_BIN || process.env.PI_BINARY || 'pi';
const LIVE_ENABLED = process.env.PI_SWARM_LIVE === '1';

function piBinaryAvailable(piBin) {
  try {
    execFileSync(piBin, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('Live pi smoke test: two workers coordinate peer-to-peer via the board', { timeout: 180_000 }, async (t) => {
  if (!LIVE_ENABLED) {
    t.skip('Set PI_SWARM_LIVE=1 to run this test against the real pi CLI.');
    return;
  }
  if (!piBinaryAvailable(PI_BIN)) {
    t.skip(`The pi CLI ("${PI_BIN}") is not available. Install pi or set PI_SWARM_PI_BIN.`);
    return;
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'pi-swarm-live-'));
  const repoDir = join(dataDir, 'sample-repo');
  const hub = new SwarmHub({ dataDir, piBinary: PI_BIN });
  const ipc = new IpcServer(dataDir, hub);

  try {
    hub.setSocketPath(await ipc.start());
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'secret.txt'), 'CODENAME=ORBIT-47\n', 'utf8');

    await hub.handleAction({
      action: 'title',
      title: 'Live Pi Smoke',
      repoRoot: repoDir,
    });

    await hub.handleAction({
      action: 'add',
      name: 'beta',
      brief:
        'Read secret.txt in the current directory. Do NOT post to @coordinator yet; just end your turn to wait. When @alpha asks you for the codename, immediately reply to @alpha using swarm_post with the exact CODENAME from secret.txt, then end your turn.',
    });

    await hub.handleAction({
      action: 'add',
      name: 'alpha',
      brief:
        'Do NOT read secret.txt yourself. Ask @beta via swarm_post for the CODENAME from secret.txt, then end your turn to wait. Once @beta replies with the codename, immediately post the final result to @coordinator via swarm_post including the exact codename.',
    });

    let found = false;
    const deadline = Date.now() + 150_000;
    while (Date.now() < deadline && !found) {
      const waitRes = await hub.waitForEvent({ mode: 'auto', timeoutSeconds: 45 });
      for (const m of waitRes.new_messages) {
        if (m.agent === 'alpha' && m.mentions.includes('coordinator') && m.text.includes('ORBIT-47')) {
          found = true;
          break;
        }
      }
      if (!found && waitRes.new_messages.some((m) => m.agent === 'system')) {
        assert.fail(`System error during smoke test: ${JSON.stringify(waitRes.new_messages)}`);
      }
    }

    assert.equal(found, true, `Expected @alpha to report ORBIT-47. Board: ${JSON.stringify(hub.readBoard({ sinceSeq: 0 }).messages)}`);

    const board = hub.readBoard({ sinceSeq: 0 }).messages;
    assert.ok(board.some((m) => m.agent === 'alpha' && m.mentions.includes('beta')), 'Expected alpha to mention @beta');
    assert.ok(
      board.some((m) => m.agent === 'beta' && m.mentions.includes('alpha') && m.text.includes('ORBIT-47')),
      'Expected beta to reply to @alpha with ORBIT-47',
    );
  } finally {
    await hub.handleAction({ action: 'kill', all: true }).catch(() => {});
    await hub.shutdown();
    await ipc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
