import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace, inspectRepo, removeWorkspace } from '../src/workspace.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim();
}

test('workspace modes: inherit, share (git worktree), branch (isolated clone), and cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-ws-'));
  const repoDir = join(root, 'repo');
  const nonGitDir = join(root, 'plain');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });

  try {
    git(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'base.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const info = await inspectRepo(repoDir);
    assert.equal(info.isGitRepo, true);
    assert.equal(info.hasHead, true);

    // 1. inherit
    const inh = await createWorkspace({ mode: 'inherit', parentCwd: repoDir, targetPath: join(root, 'unused'), branchName: 'b0' });
    assert.equal(inh.workspace, 'inherit');
    assert.equal(inh.cwd, repoDir);
    assert.equal(inh.branch, null);
    assert.equal((await removeWorkspace({ ...inh, parentCwd: repoDir })).removed, false);

    // 2. share (git worktree)
    const sharePath = join(root, 'ws', 'alpha');
    const sh = await createWorkspace({
      mode: 'share',
      parentCwd: repoDir,
      targetPath: sharePath,
      branchName: 'pi-swarm/test/alpha',
    });
    assert.equal(sh.workspace, 'share');
    assert.equal(sh.cwd, sharePath);
    assert.equal(sh.branch, 'pi-swarm/test/alpha');
    assert.equal(existsSync(join(sharePath, 'base.txt')), true);
    assert.equal(git(sharePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'pi-swarm/test/alpha');

    // 3. branch (isolated clone from the share worktree)
    const branchPath = join(root, 'ws', 'beta');
    const br = await createWorkspace({
      mode: 'branch',
      parentCwd: sharePath,
      targetPath: branchPath,
      branchName: 'pi-swarm/test/beta',
    });
    assert.equal(br.workspace, 'branch');
    assert.equal(br.cwd, branchPath);
    assert.equal(br.branch, 'pi-swarm/test/beta');
    assert.equal(existsSync(join(branchPath, 'base.txt')), true);
    assert.equal(git(branchPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'pi-swarm/test/beta');

    // Cleanup share & branch
    const workspacesDir = join(root, 'ws');
    const rmSh = await removeWorkspace({ ...sh, parentCwd: repoDir, workspacesDir });
    assert.equal(rmSh.removed, true);
    assert.equal(existsSync(sharePath), false);

    const rmBr = await removeWorkspace({ ...br, parentCwd: sharePath, workspacesDir });
    assert.equal(rmBr.removed, true);
    assert.equal(existsSync(branchPath), false);

    // 4. Non-git directory rejects share/branch
    await assert.rejects(
      () => createWorkspace({ mode: 'share', parentCwd: nonGitDir, targetPath: join(root, 'ws', 'x'), branchName: 'x' }),
      /git repository/i,
    );
    await assert.rejects(
      () => createWorkspace({ mode: 'branch', parentCwd: nonGitDir, targetPath: join(root, 'ws', 'y'), branchName: 'y' }),
      /git repository/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createWorkspace rejects a branchName that already exists in parentCwd with a clear collision error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-swarm-ws-collide-'));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });

  try {
    git(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'base.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);
    // Pre-create a branch that a worker's targeted branchName would collide with.
    git(repoDir, ['branch', 'pi-swarm/test/taken']);

    await assert.rejects(
      () =>
        createWorkspace({
          mode: 'share',
          parentCwd: repoDir,
          targetPath: join(root, 'ws', 'taken-share'),
          branchName: 'pi-swarm/test/taken',
        }),
      /already exists/i,
    );
    await assert.rejects(
      () =>
        createWorkspace({
          mode: 'branch',
          parentCwd: repoDir,
          targetPath: join(root, 'ws', 'taken-branch'),
          branchName: 'pi-swarm/test/taken',
        }),
      /already exists/i,
    );

    // The collision check runs before any filesystem mutation: neither target path was created.
    assert.equal(existsSync(join(root, 'ws', 'taken-share')), false);
    assert.equal(existsSync(join(root, 'ws', 'taken-branch')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
