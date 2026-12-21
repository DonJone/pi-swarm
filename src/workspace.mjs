/**
 * Workspace isolation for pi-swarm workers, aligned with Antigravity native swarm:
 * - "inherit": share the parent's working directory
 * - "share":   git worktree sharing the parent repository's object store
 * - "branch":  isolated local git clone
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, copyFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const WORKSPACE_MODES = Object.freeze(['inherit', 'share', 'branch']);
export const SYNC_DIRTY_MODES = Object.freeze(['snapshot', 'head', 'reject']);

async function pathExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function runGit(cwd, args, envOverride = null) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      ...(envOverride ? { env: { ...process.env, ...envOverride } } : {}),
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

/**
 * Return the currently checked-out branch name for `dir`, or null if detached / not a repo.
 */
export async function getCurrentBranch(dir) {
  const res = await runGit(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return res.ok ? res.stdout.trim() || null : null;
}

/**
 * Resolve a commit SHA representing `dir` for syncing to a remote node.
 * - Clean tree or syncDirty="head": returns HEAD directly.
 * - Dirty tree with syncDirty="reject": throws an actionable error.
 * - Dirty tree with syncDirty="snapshot" (default): builds a dangling commit-tree using an
 *   isolated temporary GIT_INDEX_FILE so the user's real index and working tree are untouched.
 */
export async function createSnapshotCommit(dir, { swarmId = 'swarm', syncDirty = 'snapshot' } = {}) {
  if (!SYNC_DIRTY_MODES.includes(syncDirty)) {
    throw new Error(`Invalid sync_dirty mode "${syncDirty}". Use: ${SYNC_DIRTY_MODES.join(', ')}.`);
  }
  const repo = await inspectRepo(dir);
  if (!repo.isGitRepo) {
    return { isGitRepo: false, gitRoot: null, hasHead: false, headSha: null, commitSha: null, dirty: false, dirtySnapshot: false };
  }
  if (!repo.hasHead) {
    return { isGitRepo: true, gitRoot: repo.gitRoot, hasHead: false, headSha: null, commitSha: null, dirty: false, dirtySnapshot: false };
  }

  const statusRes = await runGit(repo.gitRoot, ['status', '--porcelain']);
  if (!statusRes.ok) {
    throw new Error(`git status failed in "${repo.gitRoot}": ${statusRes.stderr.trim() || statusRes.stdout.trim()}`);
  }
  const dirty = statusRes.stdout.trim().length > 0;
  if (!dirty || syncDirty === 'head') {
    return {
      isGitRepo: true,
      gitRoot: repo.gitRoot,
      hasHead: true,
      headSha: repo.head,
      commitSha: repo.head,
      dirty,
      dirtySnapshot: false,
    };
  }
  if (syncDirty === 'reject') {
    throw new Error(
      `Repository "${repo.gitRoot}" has uncommitted changes and sync_dirty is "reject". Commit/stash changes or set sync_dirty="snapshot" or "head".`,
    );
  }

  const tmpIndex = join(tmpdir(), `pisw-idx-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    const idxPathRes = await runGit(repo.gitRoot, ['rev-parse', '--git-path', 'index']);
    if (idxPathRes.ok) {
      const idxPath = resolve(repo.gitRoot, idxPathRes.stdout.trim());
      if (await pathExists(idxPath)) {
        await copyFile(idxPath, tmpIndex);
      }
    }

    const idxEnv = { GIT_INDEX_FILE: tmpIndex };
    const addRes = await runGit(repo.gitRoot, ['add', '-A'], idxEnv);
    if (!addRes.ok) {
      throw new Error(`git add -A (snapshot) failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
    }
    const treeRes = await runGit(repo.gitRoot, ['write-tree'], idxEnv);
    if (!treeRes.ok) {
      throw new Error(`git write-tree (snapshot) failed: ${treeRes.stderr.trim() || treeRes.stdout.trim()}`);
    }
    const treeSha = treeRes.stdout.trim();
    const commitRes = await runGit(
      repo.gitRoot,
      ['commit-tree', treeSha, '-p', repo.head, '-m', `pi-swarm snapshot (${swarmId})`],
      {
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'pi-swarm',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'pi-swarm@local',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'pi-swarm',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'pi-swarm@local',
      },
    );
    if (!commitRes.ok) {
      throw new Error(`git commit-tree (snapshot) failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
    }
    return {
      isGitRepo: true,
      gitRoot: repo.gitRoot,
      hasHead: true,
      headSha: repo.head,
      commitSha: commitRes.stdout.trim(),
      dirty: true,
      dirtySnapshot: true,
    };
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => {});
  }
}

/**
 * Inspect whether dir is inside a git repository with a valid HEAD commit.
 */
export async function inspectRepo(dir) {
  const top = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    return { isGitRepo: false, gitRoot: null, hasHead: false, head: null };
  }
  const gitRoot = top.stdout.trim();
  const headRes = await runGit(gitRoot, ['rev-parse', '--verify', 'HEAD']);
  return {
    isGitRepo: true,
    gitRoot,
    hasHead: headRes.ok,
    head: headRes.ok ? headRes.stdout.trim() : null,
  };
}

/**
 * Provision a worker workspace according to mode ("inherit" | "share" | "branch").
 */
export async function createWorkspace({ mode = 'inherit', parentCwd, targetPath, branchName, workspacesDir }) {
  if (!WORKSPACE_MODES.includes(mode)) {
    throw new Error(`Invalid workspace mode "${mode}". Use "inherit", "share", or "branch".`);
  }
  if (mode === 'inherit') {
    return { workspace: 'inherit', cwd: parentCwd, branch: null };
  }

  // Confinement check, matching removeWorkspace()'s guarantee. Optional here
  // for backward compatibility with callers that don't yet thread a
  // workspacesDir through (e.g. a targetPath derived from untrusted input
  // would otherwise have no guard on the create path at all); pass
  // workspacesDir whenever it's available to close that gap.
  if (workspacesDir) {
    assertWithinWorkspacesDir(targetPath, workspacesDir, 'create');
  }

  const repo = await inspectRepo(parentCwd);
  if (!repo.isGitRepo) {
    throw new Error(
      `Workspace mode '${mode}' requires a Git repository; use 'inherit' for non-Git directories.`,
    );
  }
  if (!repo.hasHead) {
    throw new Error(
      `Cannot create "${mode}" workspace: "${parentCwd}" has no committed HEAD. Create an initial commit first.`,
    );
  }
  if (await pathExists(targetPath)) {
    throw new Error(`Workspace path already exists: ${targetPath}`);
  }

  // Pre-check branch collision with a clear, actionable error instead of
  // letting git fail mid-operation (worktree add / clone+checkout) and
  // potentially leaving partial state behind.
  const branchCheck = await runGit(parentCwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
  if (branchCheck.ok) {
    throw new Error(
      `Branch "${branchName}" already exists in "${parentCwd}"; choose a different worker/branch name.`,
    );
  }

  await mkdir(dirname(targetPath), { recursive: true });

  if (mode === 'share') {
    const res = await runGit(parentCwd, ['worktree', 'add', '-b', branchName, targetPath, 'HEAD']);
    if (!res.ok) {
      if (await pathExists(targetPath)) await rm(targetPath, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return { workspace: 'share', cwd: targetPath, branch: branchName };
  }

  // mode === 'branch': isolated local clone checked out on a dedicated branch.
  // Capture the source HEAD commit explicitly so a detached HEAD on the
  // source repository (not pointing at any branch) is handled the same way
  // as an attached one: the new branch always starts from the exact commit
  // the source had, regardless of how the clone itself resolved its own HEAD.
  const sourceHeadSha = repo.head;
  const cloneRes = await runGit(dirname(targetPath), ['clone', '--local', '--no-hardlinks', parentCwd, targetPath]);
  if (!cloneRes.ok) {
    if (await pathExists(targetPath)) await rm(targetPath, { recursive: true, force: true });
    throw new Error(`git clone failed: ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`);
  }
  const coRes = await runGit(targetPath, ['checkout', '-b', branchName, sourceHeadSha]);
  if (!coRes.ok) {
    await rm(targetPath, { recursive: true, force: true });
    throw new Error(`git checkout -b failed: ${coRes.stderr.trim() || coRes.stdout.trim()}`);
  }
  return { workspace: 'branch', cwd: targetPath, branch: branchName };
}

/**
 * Verify that a workspace path is strictly inside the managed workspaces
 * directory before any destructive filesystem or git operation runs on it.
 * Throws a clear error instead of silently refusing, so callers cannot
 * mistake a rejected deletion for a no-op.
 */
function assertWithinWorkspacesDir(path, workspacesDir, action = 'access') {
  if (!workspacesDir) {
    throw new Error(`"workspacesDir" is required to verify the workspace path is safe to ${action}.`);
  }
  const resolvedRoot = resolve(workspacesDir);
  const resolvedPath = resolve(path);
  const rel = relative(resolvedRoot, resolvedPath);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `Refusing to ${action} workspace "${path}": it is outside the managed workspaces directory "${workspacesDir}".`,
    );
  }
}

/**
 * Delete a worker's isolated workspace ("share" worktree or "branch" clone).
 * No-op for "inherit".
 */
export async function removeWorkspace({ workspace, parentCwd, cwd, branch, workspacesDir }) {
  if (workspace === 'inherit' || !cwd) {
    return { removed: false };
  }

  assertWithinWorkspacesDir(cwd, workspacesDir, 'remove');

  if (workspace === 'branch') {
    if (await pathExists(cwd)) {
      await rm(cwd, { recursive: true, force: true });
      return { removed: true };
    }
    return { removed: false };
  }

  // workspace === 'share'
  const repo = parentCwd ? await inspectRepo(parentCwd) : { isGitRepo: false, gitRoot: null };
  const gitRoot = repo.gitRoot || parentCwd;
  let removed = false;

  if (await pathExists(cwd)) {
    const res = gitRoot ? await runGit(gitRoot, ['worktree', 'remove', '--force', cwd]) : { ok: false };
    if (!res.ok) {
      await rm(cwd, { recursive: true, force: true });
    }
    removed = true;
  }

  if (gitRoot) {
    await runGit(gitRoot, ['worktree', 'prune']);
    if (branch) {
      // Tidy merged branches automatically; leave unmerged branches intact so commits are recoverable.
      await runGit(gitRoot, ['branch', '-d', branch]);
    }
  }

  return { removed };
}
