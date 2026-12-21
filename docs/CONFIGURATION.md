# Configuration reference

This page documents every environment variable and CLI flag that `src/mcp-server.mjs` accepts, plus host configuration examples and troubleshooting steps.

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `PI_SWARM_DEFAULT_MODEL` | Default worker model spec, for example `provider/model` or `provider/model:high`. Used when a worker is added without an explicit `model`. | unset. When unset, workers use the `pi` CLI's own configured default model. |
| `PI_SWARM_WORKER_THINKING` | Default thinking level for direct (depth-1) workers. | `medium` |
| `PI_SWARM_HELPER_THINKING` | Default thinking level for nested (depth-2 and deeper) helper workers. | `low` |
| `PI_SWARM_PI_BIN` (alias `PI_BINARY`) | Path or executable name used to launch the `pi` CLI. `PI_SWARM_PI_BIN` takes priority when both are set. | `pi` |
| `PI_SWARM_REQUEST_TIMEOUT_MS` | Per-request timeout for a single worker turn, in milliseconds. The timer pauses while tools run. | `300000` |
| `PI_SWARM_ABORT_GRACE_MS` | Grace period after a timeout or abort before the worker process is force-killed, in milliseconds. | `5000` |
| `PI_SWARM_MAX_WORKERS` | Upper bound on active workers per swarm. Enforced in `addWorker()` before provisioning; exceeding it throws a clear error. | `128` |
| `PI_SWARM_SPAWN_CONCURRENCY` | Chunk size for batched worker boot in `addWorker()`. Instead of booting all requested workers in one unbounded `Promise.allSettled`, boots run in sequential, order-preserving batches of this size. | `8` |
| `PI_SWARM_MAX_CONCURRENT_TURNS` | Maximum number of worker turns (`worker.prompt()` calls) allowed to run at once, enforced by a FIFO queue/semaphore around `#deliverWakePrompt`. `0` means unlimited. | `16` (`0` = unlimited) |
| `PI_SWARM_DATA_DIR` | Fallback persistent state directory, used when the `--data-dir` CLI flag is omitted. | a directory under the user's home folder |
| `PI_SWARM_NODES_FILE` | Path to a JSON cluster nodes configuration file. Overrides `<data-dir>/nodes.json`. | unset (`<data-dir>/nodes.json` if present) |
| `PI_SWARM_NODES` | Inline JSON or compact shorthand (`linux-1=user@host1,linux-2=user@host2:2222`) defining cluster nodes when no nodes file is passed. | unset |
| `PI_SWARM_NODE_POLICY` | Multi-node scheduling policy: `least_loaded`, `most_memory`, or `round_robin`. | `least_loaded` |
| `PI_SWARM_INCLUDE_LOCAL` | Set `true` to also schedule workers on the hub machine when remote nodes are configured. | `false` when remote nodes exist; `true` otherwise |
| `PI_SWARM_SYNC_DIRTY` | How local uncommitted changes sync to remote SSH nodes: `snapshot` (lossless temporary commit-tree), `head` (committed `HEAD` only), or `reject`. | `snapshot` |
| `PI_SWARM_IPC_MODE` | Remote worker IPC transport: `tunnel` (SSH reverse tunnel over loopback) or `tcp` (direct LAN HTTP TCP). | `tunnel` |
| `PI_SWARM_IPC_HOST` | Bind address for TCP IPC when `PI_SWARM_IPC_MODE=tcp`. | `127.0.0.1` (`0.0.0.0` in `tcp` mode) |
| `PI_SWARM_IPC_PORT` | Bind port for TCP IPC (`0` allocates an ephemeral port). | `0` |
| `PI_SWARM_IPC_ADVERTISE_HOST` | Hub host/IP advertised to remote workers in direct `tcp` mode. | unset |
| `PI_SWARM_PANEL_HTML` | Optional path to an alternate built panel HTML bundle served by `swarm_panel`. | `dist/panel.html` |

## CLI flags

`src/mcp-server.mjs` accepts these flags:

| Flag | Purpose |
| --- | --- |
| `--data-dir <path>` | Persistent state directory for swarm boards, rosters, and sessions. Overrides `PI_SWARM_DATA_DIR`. |
| `--nodes-file <path>` | Path to cluster nodes JSON configuration. Overrides `PI_SWARM_NODES_FILE`. |
| `--default-model <spec>` | Default worker model spec. Overrides `PI_SWARM_DEFAULT_MODEL`. |
| `--pi-bin <path>` | Path to the `pi` CLI executable. Overrides `PI_SWARM_PI_BIN` and `PI_BINARY`. |
| `-h`, `--help` | Print CLI usage and exit. |

## Multi-node cluster configuration (`nodes.json`)

Place a `nodes.json` file in your `--data-dir` (for example `~/.gemini/antigravity/pi-swarm/nodes.json`), or point to one with `--nodes-file` or `PI_SWARM_NODES_FILE`.

When one or more SSH nodes are configured, `include_local` defaults to `false` so the coordinator host runs zero worker processes and offloads all memory usage to remote machines. Each node supports an ordered `endpoints` list for automatic failover (for example, LAN first with a short connect timeout, falling back to an FRP relay address when away from the LAN), as well as `~/.ssh/config` host aliases.

```json
{
  "policy": "least_loaded",
  "include_local": false,
  "sync_dirty": "snapshot",
  "ipc": {
    "mode": "tunnel"
  },
  "nodes": [
    {
      "id": "linux-1",
      "transport": "ssh",
      "endpoints": [
        { "host": "192.168.1.101", "user": "ci", "label": "lan", "connect_timeout": 3 },
        { "host": "frp.example.com", "user": "ci", "port": 6021, "label": "frp", "connect_timeout": 10 }
      ],
      "max_workers": 8,
      "pi_bin": "pi",
      "data_dir": "~/.pi-swarm-remote",
      "reverse_forwards": [],
      "tags": ["linux"],
      "repo_map": {
        "/path/to/local/repo": "/srv/repos/repo"
      }
    },
    {
      "id": "linux-2",
      "transport": "ssh",
      "endpoints": ["linux-2-lan", "linux-2-frp"],
      "max_workers": 8,
      "pi_bin": "pi",
      "data_dir": "~/.pi-swarm-remote",
      "tags": ["linux", "high-mem"]
    }
  ]
}
```

### Remote Linux prerequisites

On each Linux host:
1. Configure passwordless SSH key authentication from your hub host (and any `~/.ssh/config` aliases if using alias names).
2. Install Git and Node.js 22+.
3. Install the `pi` CLI (`npm i -g @mariozechner/pi-coding-agent` or your provider's `pi` package) and authenticate its provider credentials. If your provider gateway runs only on the hub machine's loopback interface, add `"reverse_forwards": ["127.0.0.1:<port>:127.0.0.1:<port>"]` to each SSH node so remote workers reach it over the encrypted SSH tunnel (works over both LAN and FRP). You do **not** need to clone `pi-swarm` onto remote hosts; the hub auto-stages `worker-extension.ts` on demand.
4. Run `swarm(action="nodes")` from your coordinator to verify online status, active endpoint, available RAM, and `pi` binary availability.

### Syncing remote edits back

Remote workers in `share` or `branch` mode work on isolated branches on their assigned Linux host and are instructed to commit changes before posting `DONE`. Run:

- `swarm(action="sync", name="<worker>")` or `swarm(action="sync", all=true)` to `git fetch` remote branches into your local repository.
- Review and merge locally with standard `git diff` / `git merge <branch>`.
- `swarm(action="kill", ...)` also performs a best-effort pre-kill fetch before deleting a remote workspace.

## Model and thinking resolution order

1. An explicit `model` or `thinking` value passed to a single `swarm` action call.
2. `PI_SWARM_DEFAULT_MODEL` or `--default-model` for the model; `PI_SWARM_WORKER_THINKING` or `PI_SWARM_HELPER_THINKING` for thinking, depending on worker depth.
3. If no model is configured anywhere, the worker omits `--model` entirely and relies on the `pi` CLI's own configured default model. The stored model string becomes `default`, or `default:<thinking>` when a thinking level is set.

Thinking levels, from lightest to heaviest: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

## Standalone MCP client examples

### Claude Desktop

Add to your Claude Desktop MCP configuration file:

```json
{
  "mcpServers": {
    "pi-swarm": {
      "command": "node",
      "args": [
        "/path/to/your-repo/src/mcp-server.mjs",
        "--data-dir", "/path/to/your-data-dir",
        "--default-model", "provider/model:medium"
      ]
    }
  }
}
```

### Cursor

Add to your Cursor MCP configuration (`mcp.json`):

```json
{
  "mcpServers": {
    "pi-swarm": {
      "command": "node",
      "args": ["/path/to/your-repo/src/mcp-server.mjs"],
      "env": {
        "PI_SWARM_DATA_DIR": "/path/to/your-data-dir",
        "PI_SWARM_PI_BIN": "pi"
      }
    }
  }
}
```

### Generic stdio MCP host

Any MCP host that launches a stdio server can run:

```bash
node /path/to/your-repo/src/mcp-server.mjs --data-dir /path/to/your-data-dir
```

Set environment variables in the host's process environment, or pass equivalent CLI flags.

## Troubleshooting

### `pi` CLI not found

If spawning the `pi` CLI fails with `ENOENT`, Pi Swarm cannot find the binary. Install the `pi` CLI, or set `PI_SWARM_PI_BIN` (or `PI_BINARY`) to its full path.

### Worker requests time out

Each worker turn is a single attempt with a timeout controlled by `PI_SWARM_REQUEST_TIMEOUT_MS` (default `300000` ms). The timer pauses while tools run. If a worker legitimately needs more time, raise this value. On timeout, the turn is aborted, the worker returns to `waiting` or `stopped`, and a `[SYSTEM]` notice is posted. Re-mention the worker to retry.

### `share` or `branch` workspace fails outside Git

The `share` (Git worktree) and `branch` (isolated Git clone) workspace modes require the target repository to be a Git repository. Use `inherit` for non-Git directories, or initialize Git in the repository first.

### `dist/panel.html` is stale

If the side panel does not reflect recent `ui/` changes, rebuild it:

```bash
npm run build:ui
```

Run `npm run check:ui` to verify the bundle is current without rebuilding it.

### IPC socket issues

Pi Swarm uses a local IPC socket for coordinator-to-hub communication:

- On Windows, it uses a named pipe under `\\.\pipe\`.
- On POSIX systems, it uses a Unix domain socket, normally alongside the data directory. If the computed path is too long for the platform limit, Pi Swarm falls back to a short, hashed socket path under the system temporary directory.
- On POSIX systems, the socket file is created with permissions restricted to the owner (`0600`). If this permission cannot be set, a warning is printed to standard error; treat this as a signal to check the data directory's permissions.
