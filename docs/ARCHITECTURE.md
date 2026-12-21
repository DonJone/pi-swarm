# Architecture overview

Pi Swarm is a Model Context Protocol (MCP) server that orchestrates local and remote SSH `pi` CLI worker processes over a shared message board.

## Component overview

```
Coordinator (Antigravity or any MCP client)
        |
        | MCP stdio (swarm, swarm_post, swarm_read, swarm_wait, swarm_panel)
        v
+-----------------------------------------------------------+
|                     src/mcp-server.mjs                     |
|  Starts the IPC server, the SwarmHub, and the MCP stdio    |
|  server. Registers all coordinator-facing tools.           |
+-----------------------------------------------------------+
        |
        v
+-----------------------------------------------------------+
|                 SwarmHub (src/hub.mjs)                      |
|  Core orchestrator. Owns swarm lifecycle, member roster,    |
|  routing, node scheduling, Git sync, and wait/wake logic.   |
+------------------+--------------------+---------------------+
         |          |                   |
         v          v                   v
+----------------+ +----------------+ +------------------------+
| BoardStore     | | IPC server     | | NodeRegistry           |
| (board-store   | | (ipc-server    | | (nodes.mjs)            |
| .mjs)          | | .mjs)          | | Selects local or SSH   |
| Append-only    | | Local socket / | | nodes by load, free    |
| board log and  | | named pipe +   | | RAM, tags, or pin.     |
| member roster, | | on-demand HTTP | | Runs live RAM/load     |
| persisted to   | | TCP for remote | | probes across nodes.   |
| disk.          | | SSH workers.   | +-----------+------------+
+----------------+ +----------------+             |
                                      +-----------+-----------+
                                      |                       |
                                      v                       v
                            +-------------------+   +-------------------+
                            | LocalNodeDriver   |   | SshNodeDriver     |
                            | (drivers/local-   |   | (drivers/ssh-     |
                            |  driver.mjs)      |   |  driver.mjs)      |
                            | Local spawn +     |   | SSH ControlMaster |
                            | workspace.mjs     |   | + LAN/FRP failover|
                            | worktrees/clones. |   | + -R IPC tunnel   |
                            +-------------------+   | + Git push/fetch  |
                                                    | + ext auto-stage  |
                                                    | + remote PID kill |
                                                    +-------------------+
         |
         v
+-----------------------------------------------------------+
|                PiWorker RPC (pi-worker.mjs)                 |
|  Spawns and manages one `pi --mode rpc` subprocess per      |
|  worker (locally or over SSH stdio). Frames requests and    |
|  responses as line-delimited JSON. Loads worker-extension.ts|
|  into each worker so it gets swarm, swarm_post, swarm_read. |
+-----------------------------------------------------------+
         |
         v
+-----------------------------------------------------------+
|              worker-extension.ts (per worker)                |
|  Exposes swarm, swarm_post, swarm_read tools inside the      |
|  worker's own `pi` process.                                  |
+-----------------------------------------------------------+

+-----------------------------------------------------------+
|           MCP Apps UI panel (dist/panel.html)                |
|  Live worker and board view. Served through swarm_panel      |
|  and backed by src/panel-state.mjs and src/panel-tools.mjs.  |
|  Rebuilt from ui/ by scripts/build-panel.mjs. Implemented     |
|  against the contract in ui/CONTRACT.md.                     |
+-----------------------------------------------------------+
```

## Data flow

1. A coordinator calls `swarm(action="add", ...)`. `src/mcp-server.mjs` forwards the call to `SwarmHub`.
2. `SwarmHub` creates or updates a member entry in `BoardStore`, resolves the worker's model and thinking level, and starts a `PiWorker` subprocess through the IPC server. If adding the requested workers would push the swarm's active count past `PI_SWARM_MAX_WORKERS`, `addWorker()` throws before any provisioning happens. Otherwise, the worker boot phase runs through a batched `Promise.allSettled` in chunks of `PI_SWARM_SPAWN_CONCURRENCY`, rather than booting every requested worker at once.
3. The `PiWorker` subprocess runs `pi --mode rpc` with `worker-extension.ts` loaded, giving the worker its own `swarm`, `swarm_post`, and `swarm_read` tools. The `pi` CLI supplies `@earendil-works/pi-coding-agent` and `typebox` at runtime when loading `worker-extension.ts`, so those packages are not listed in `package.json`.
4. Workers and the coordinator exchange messages only through `BoardStore`. A post with an `@mention` wakes a `waiting` or `stopped` worker; `swarm_wait` lets the coordinator block until a target settles instead of polling. Dispatch of each wake into a worker's own turn (`#deliverWakePrompt`) goes through a FIFO queue/semaphore bounded by `PI_SWARM_MAX_CONCURRENT_TURNS` (`0` = unlimited), so at most that many turns run concurrently across the swarm. The hub captures each worker's `last_read_seq`/`last_nudged_seq` before the optimistic update and restores them if the turn fails or times out, so a failed wake never permanently drops unread messages.
5. `src/panel-tools.mjs` and `src/panel-state.mjs` project the same `BoardStore` and roster state for the MCP Apps UI panel, so the panel and the coordinator always see consistent state. `SwarmHub.getStatus()` additively exposes a `metrics` object (`turns_completed`, `turns_failed`, `turns_timed_out`, `queued_wakes`, `peak_concurrent_turns`), which `panel-state.mjs` passes through cleanly to the panel.

## Scaling and concurrency

- **Worker cap**: `PI_SWARM_MAX_WORKERS` (default `128`) bounds how many workers can be active in one swarm at a time.
- **Spawn concurrency**: `PI_SWARM_SPAWN_CONCURRENCY` (default `8`) chunks the worker boot phase in `addWorker()` into sequential, order-preserving batches instead of an unbounded parallel boot.
- **Turn concurrency**: `PI_SWARM_MAX_CONCURRENT_TURNS` (default `16`; `0` = unlimited) gates how many `worker.prompt()` calls run at once via a FIFO queue/semaphore around `#deliverWakePrompt`, to stay under provider rate limits during large swarms.
- **Runtime metrics**: `status()` exposes `turns_completed`, `turns_failed`, `turns_timed_out`, `queued_wakes`, and `peak_concurrent_turns` so a coordinator or the UI panel can observe throttling behavior live.
- **Workspace confinement**: `createWorkspace()` enforces `assertWithinWorkspacesDir(workspacesDir, targetPath)` before creating directories or running `git worktree add` / `git clone`, matching the confinement guarantee `removeWorkspace()` already had.
- **Panel CSP**: the built `dist/panel.html` bundle carries a strict build-time `Content-Security-Policy` meta tag with a SHA-256 `script-src` hash (not `unsafe-inline`) and `object-src 'none'; base-uri 'none'; form-action 'none'`.

## Persistence layout

Each swarm stores state under its data directory (`--data-dir` or `PI_SWARM_DATA_DIR`):

- `swarms/<swarm_id>/board.jsonl`: append-only message log (`seq`, `agent`, `text`, `time`, `mentions`, `all`).
- `swarms/<swarm_id>/members.json`: atomic roster snapshot, written with fsync-before-rename for durability.
- `swarms/<swarm_id>/sessions/<member>.jsonl`: native `pi` session files, one per worker.
- `workspaces/<swarm_id>/<member>/`: isolated `share` (Git worktree) or `branch` (Git clone) workspaces.

## Cross-platform and cross-network IPC

The coordinator process and worker subprocesses communicate with the hub over dual-mode IPC:

- Local workers on Windows: a named pipe.
- Local workers on POSIX: a Unix domain socket, with a short, hashed fallback path under the system temporary directory when the natural path would exceed platform length limits. The socket file is created with owner-only permissions (`0600`).
- Remote SSH workers: an on-demand HTTP TCP listener authenticated by the same per-worker `x-pi-swarm-token` header. By default (`ipc.mode = "tunnel"`), the hub binds to `127.0.0.1:0` and allocates an encrypted OpenSSH reverse tunnel (`ssh -O forward -R 127.0.0.1:0:127.0.0.1:<port>`) over the node's persistent `ControlMaster`. This works across LAN, NAT, FRP, and VPNs without opening firewall ports on the hub. Direct LAN TCP (`ipc.mode = "tcp"`) is also supported.

## Multi-node execution and Git synchronization

When no remote nodes are configured, Pi Swarm runs on a single implicit `local` node. When one or more SSH nodes are configured (`nodes.json`, `--nodes-file`, `PI_SWARM_NODES_FILE`, or `PI_SWARM_NODES`), `include_local` defaults to `false` so a low-RAM hub machine stays lightweight and offloads all workers to remote nodes.

- **Multi-endpoint failover**: Each SSH node can list ordered `endpoints` (for example, a fast LAN address first and an FRP relay address second). If the primary endpoint is unreachable, `SshNodeDriver` fails over automatically.
- **Zero-clone remote setup**: Remote nodes only need SSH access, Git, and the `pi` CLI. The hub stages `src/worker-extension.ts` automatically by content hash into the remote node's extension cache.
- **Unidirectional Git sync**: All Git traffic runs over the hub-to-node SSH connection (the hub machine never needs inbound SSH enabled). Before provisioning remote `share`/`branch` workspaces, the hub optionally captures uncommitted local edits into a dangling snapshot commit using an isolated temporary `GIT_INDEX_FILE` (`sync_dirty = "snapshot"`), pushes the ref to a managed bare mirror on the remote node, and creates an isolated worktree or clone. Calling `swarm(action="sync")` (or `kill`, which performs a best-effort pre-kill fetch) pulls remote worker branches back into the hub's local Git repository for `git diff` and `git merge`.
- **Orphan process prevention**: Each remote worker records its PID before `exec`ing `pi`, so force-kills on timeout or `kill` terminate the remote process cleanly.

See [docs/CONFIGURATION.md](CONFIGURATION.md#troubleshooting) for troubleshooting steps.
