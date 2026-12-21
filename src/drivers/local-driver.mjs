/**
 * LocalNodeDriver: executes pi workers and Git workspaces directly on the hub host.
 * Preserves exact backward compatibility with single-host pi-swarm.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { freemem, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolvePiBinary } from '../pi-worker.mjs';
import { createWorkspace, inspectRepo, removeWorkspace } from '../workspace.mjs';

const execFileAsync = promisify(execFile);

export class LocalNodeDriver {
  constructor(config, { piBinary = resolvePiBinary() } = {}) {
    this.id = config.id || 'local';
    this.transport = 'local';
    this.config = config;
    this.piBinary = config.pi_bin || piBinary;
    this.lastHealth = null;
  }

  async probe() {
    const enabled = this.config.enabled !== false && this.config.max_workers > 0;
    const totalMb = Math.round(totalmem() / (1024 * 1024));
    const availMb = Math.round(freemem() / (1024 * 1024));
    const load1m = Number((loadavg()[0] || 0).toFixed(2));
    this.lastHealth = {
      id: this.id,
      transport: 'local',
      host: 'localhost',
      enabled,
      max_workers: this.config.max_workers,
      tags: [...(this.config.tags || [])],
      status: enabled ? 'online' : 'disabled',
      mem_total_mb: totalMb,
      mem_available_mb: availMb,
      load_1m: load1m,
      latency_ms: 0,
      pi_available: true,
      error: null,
      checked_at: new Date().toISOString(),
    };
    return this.lastHealth;
  }

  async listModels({ all = false, search = '' } = {}) {
    const args = ['--list-models'];
    if (!all && typeof search === 'string' && search.trim()) {
      args.push(search.trim());
    }
    const { stdout } = await execFileAsync(this.piBinary, args, {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
    });
    return stdout.trim();
  }

  async provisionWorkspace({ mode, parentCwd, targetPath, branchName, localWorkspacesDir }) {
    const provisioned = await createWorkspace({
      mode,
      parentCwd,
      targetPath,
      branchName,
      workspacesDir: localWorkspacesDir,
    });
    return {
      ...provisioned,
      remoteMirrorPath: null,
      baseSha: null,
      dirtySnapshot: false,
    };
  }

  async removeWorkspace({ workspace, parentCwd, cwd, branch, localWorkspacesDir }) {
    return removeWorkspace({
      workspace,
      parentCwd,
      cwd,
      branch,
      workspacesDir: localWorkspacesDir,
    });
  }

  async syncWorkspaceBack({ cwd, branch }) {
    if (!cwd) {
      return { synced: false, node: this.id, branch: branch || null, note: 'No workspace directory recorded.' };
    }
    const repo = await inspectRepo(cwd);
    if (!repo.isGitRepo) {
      return {
        synced: true,
        local: true,
        node: this.id,
        branch: branch || null,
        dirty_files: [],
        note: 'Local non-Git workspace is already on this host.',
      };
    }
    let dirtyFiles = [];
    try {
      const { stdout } = await execFileAsync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' });
      dirtyFiles = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      // Ignore status errors for removed workspaces.
    }
    return {
      synced: true,
      local: true,
      node: this.id,
      branch: branch || null,
      local_ref: branch ? `refs/heads/${branch}` : null,
      commit: repo.head,
      dirty_files: dirtyFiles,
      note: 'Local workspace is already on this host.',
    };
  }

  async readSessionFile(sessionFile) {
    if (!sessionFile || !existsSync(sessionFile)) return null;
    try {
      return await readFile(sessionFile, 'utf8');
    } catch {
      return null;
    }
  }

  async prepareSession({ workerName, localSessionsDir, forkSource }) {
    await mkdir(localSessionsDir, { recursive: true });
    const sessionFile = join(localSessionsDir, `${workerName}.jsonl`);
    let forkFromSession = null;

    if (forkSource && forkSource.sessionFile) {
      if (forkSource.nodeId === this.id) {
        if (!existsSync(forkSource.sessionFile)) {
          throw new Error(`Cannot fork session: source file not found at "${forkSource.sessionFile}".`);
        }
        forkFromSession = forkSource.sessionFile;
      } else {
        const raw = await forkSource.driver.readSessionFile(forkSource.sessionFile);
        if (raw === null) {
          throw new Error(
            `Cannot fork cross-node session from node "${forkSource.nodeId}": session file "${forkSource.sessionFile}" was not found.`,
          );
        }
        const staged = join(localSessionsDir, `_fork-${workerName}.jsonl`);
        await writeFile(staged, raw, 'utf8');
        forkFromSession = staged;
      }
    }

    return {
      sessionDir: localSessionsDir,
      sessionFile,
      forkFromSession,
      skipLocalForkExistsCheck: false,
    };
  }

  async prepareWorkerLaunch({ args, cwd, env, ipcServer, socketPath }) {
    const resolvedSocket = socketPath || ipcServer?.socketPath;
    if (!resolvedSocket) {
      throw new Error('Hub IPC socket is not started.');
    }
    const extraEnv = this.config.env && typeof this.config.env === 'object' ? this.config.env : {};
    return {
      command: this.piBinary,
      spawnArgs: args,
      spawnOptions: {
        cwd,
        env: {
          ...process.env,
          ...extraEnv,
          ...env,
          PI_SWARM_SOCKET: resolvedSocket,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
      remote: false,
    };
  }

  async close() {
    // Nothing to tear down for local execution.
  }
}
