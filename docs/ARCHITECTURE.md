# Architecture overview

Pi Swarm is a Model Context Protocol (MCP) server that orchestrates local `pi` CLI worker processes over a shared message board.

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
|  routing, and wait/wake logic.                              |
+------------------+--------------------+---------------------+
         |          |                   |
         v          v                   v
+----------------+ +----------------+ +------------------------+
| BoardStore     | | IPC server     | | Workspace manager       |
| (board-store   | | (ipc-server    | | (workspace.mjs)         |
| .mjs)          | | .mjs)          | |                          |
| Append-only    | | Local socket   | | Creates and removes      |
| board log and  | | or named pipe  | | inherit/share/branch     |
| member roster, | | so worker      | | workspaces (shared dir,  |
| persisted to   | | processes can  | | Git worktree, isolated   |
| disk.          | | reach the hub. | | Git clone).               |
+----------------+ +----------------+ +------------------------+
         |
         v
+-----------------------------------------------------------+
|                PiWorker RPC (pi-worker.mjs)                 |
|  Spawns and manages one `pi --mode rpc` subprocess per      |
|  worker. Frames requests and responses as line-delimited    |
|  JSON. Loads worker-extension.ts into each worker so it     |
|  gets the swarm, swarm_post, and swarm_read tools.          |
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
2. `SwarmHub` creates or updates a member entry in `BoardStore`, resolves the worker's model and thinking level, and starts a `PiWorker` subprocess through the IPC server.
3. The `PiWorker` subprocess runs `pi --mode rpc` with `worker-extension.ts` loaded, giving the worker its own `swarm`, `swarm_post`, and `swarm_read` tools. The `pi` CLI supplies `@earendil-works/pi-coding-agent` and `typebox` at runtime when loading `worker-extension.ts`, so those packages are not listed in `package.json`.
4. Workers and the coordinator exchange messages only through `BoardStore`. A post with an `@mention` wakes a `waiting` or `stopped` worker; `swarm_wait` lets the coordinator block until a target settles instead of polling.
5. `src/panel-tools.mjs` and `src/panel-state.mjs` project the same `BoardStore` and roster state for the MCP Apps UI panel, so the panel and the coordinator always see consistent state.

## Persistence layout

Each swarm stores state under its data directory (`--data-dir` or `PI_SWARM_DATA_DIR`):

- `swarms/<swarm_id>/board.jsonl`: append-only message log (`seq`, `agent`, `text`, `time`, `mentions`, `all`).
- `swarms/<swarm_id>/members.json`: atomic roster snapshot, written with fsync-before-rename for durability.
- `swarms/<swarm_id>/sessions/<member>.jsonl`: native `pi` session files, one per worker.
- `workspaces/<swarm_id>/<member>/`: isolated `share` (Git worktree) or `branch` (Git clone) workspaces.

## Cross-platform IPC

The coordinator process and worker subprocesses communicate with the hub over local IPC:

- Windows: a named pipe.
- POSIX: a Unix domain socket, with a short, hashed fallback path under the system temporary directory when the natural path would exceed platform length limits. The socket file is created with owner-only permissions.

See [docs/CONFIGURATION.md](CONFIGURATION.md#troubleshooting) for troubleshooting steps.
