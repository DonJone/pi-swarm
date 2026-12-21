# pi-swarm

Peer-to-peer multi-agent orchestration for local and remote SSH `pi` CLI workers. Pi Swarm runs as a Model Context Protocol (MCP) server. It works as an Antigravity plugin with a live side panel, and as a standalone MCP server for other MCP clients.

## What it does

Pi Swarm lets a coordinator (an AI agent or a human-operated MCP client) spawn and manage a swarm of local or remote SSH `pi` CLI worker processes. Workers:

- Share a single append-only message board. Workers post updates with `@mention` routing instead of returning plain text.
- Scale across machines over SSH (LAN, FRP, or VPN). Configure remote Linux hosts in `nodes.json` to offload worker memory off your main workstation with automatic load/memory scheduling, LAN-to-FRP endpoint failover, encrypted reverse-tunnel IPC, and bidirectional Git branch sync.
- Run with configurable thinking tiers. Direct workers default to `medium` thinking; nested helper workers default to `low` thinking.
- Choose a workspace isolation mode per worker: `inherit` (shared directory), `share` (Git worktree), or `branch` (isolated Git clone).
- Report status (`waiting`, `working`, `stopped`, `killed`) so the coordinator can track swarm activity without polling.

A bundled MCP Apps side panel shows live worker status and the board feed.

## Prerequisites

- Node.js 22 or later.
- The `pi` CLI, installed and authenticated with at least one provider.
- Git. Required for the `share` and `branch` workspace modes. Not required for `inherit`.

## Quick start

### A. Antigravity plugin

1. Clone this repository:

   ```bash
   git clone https://github.com/DonJone/pi-swarm.git
   ```

2. Link or install the cloned folder as an Antigravity plugin. Replace `<path/to/pi-swarm>` with the actual path where you cloned it:

   ```bash
   ln -s <path/to/pi-swarm> ~/.gemini/config/plugins/pi-swarm
   ```

3. Reload Antigravity. The plugin exposes `swarm`, `swarm_post`, `swarm_read`, `swarm_wait`, and `swarm_panel` tools, plus the `pi-swarm` skill.

### B. Standalone MCP client

Pi Swarm also runs as a plain stdio MCP server, so it works with any MCP-compatible client (for example Claude Desktop or Cursor).

Add an entry like this to your client's MCP configuration, using the absolute path to your clone:

```json
{
  "mcpServers": {
    "pi-swarm": {
      "command": "node",
      "args": [
        "/path/to/your-repo/src/mcp-server.mjs",
        "--data-dir", "/path/to/your-data-dir"
      ]
    }
  }
}
```

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for all CLI flags and environment variables, including host-specific examples.

## Configuration summary

| Setting | Purpose | Default |
| --- | --- | --- |
| `PI_SWARM_DEFAULT_MODEL` | Default worker model spec | unset (uses the `pi` CLI's own default) |
| `PI_SWARM_WORKER_THINKING` | Thinking level for direct workers | `medium` |
| `PI_SWARM_HELPER_THINKING` | Thinking level for nested helper workers | `low` |
| `PI_SWARM_PI_BIN` (alias `PI_BINARY`) | Path or executable name for the `pi` CLI | `pi` |
| `PI_SWARM_REQUEST_TIMEOUT_MS` | Per-request timeout, in milliseconds | `300000` |
| `PI_SWARM_ABORT_GRACE_MS` | Grace period after abort before force-kill, in milliseconds | `5000` |
| `PI_SWARM_MAX_WORKERS` | Upper bound on active workers per swarm | `128` |
| `PI_SWARM_SPAWN_CONCURRENCY` | Chunk size for batched worker boot | `8` |
| `PI_SWARM_MAX_CONCURRENT_TURNS` | Max concurrent worker turns (FIFO queue); `0` is unlimited | `16` (`0` = unlimited) |
| `PI_SWARM_DATA_DIR` | Fallback data directory when `--data-dir` is omitted | see [docs/CONFIGURATION.md](docs/CONFIGURATION.md) |
| `PI_SWARM_NODES_FILE` | Cluster nodes JSON file (multi-host SSH offloading) | `<data-dir>/nodes.json` if present |
| `PI_SWARM_NODES` | Inline JSON or shorthand SSH node list (`id=user@host`) | unset |
| `PI_SWARM_NODE_POLICY` | Cluster scheduling policy (`least_loaded`, `most_memory`, `round_robin`) | `least_loaded` |
| `PI_SWARM_PANEL_HTML` | Optional path to a custom panel HTML bundle | `dist/panel.html` |
| `--data-dir <path>` | CLI flag: persistent state directory | see [docs/CONFIGURATION.md](docs/CONFIGURATION.md) |
| `--nodes-file <path>` | CLI flag: cluster nodes JSON configuration | unset |
| `--default-model <spec>` | CLI flag: default worker model spec | unset |
| `--pi-bin <path>` | CLI flag: path to the `pi` CLI | `pi` |
| `-h, --help` | CLI flag: print usage and exit | - |

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Core concepts

- **Shared board**: every worker and the coordinator post to one append-only log. Use `@name` or `@all` to wake a waiting or stopped worker.
- **Thinking tiers**: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Direct workers default to `medium`; nested helpers default to `low`. Switch a worker's thinking level in place without losing its conversation.
- **Workspace modes**: `inherit` (shared directory, fastest), `share` (Git worktree, for concurrent edits to the same repository), `branch` (isolated Git clone, for fully independent work).
- **Multi-node SSH clusters**: offload workers to remote Linux/POSIX hosts with `nodes.json`. Uses SSH `ControlMaster` multiplexing, ordered LAN/FRP endpoint failover, reverse-tunnel IPC, automatic extension staging, and Git snapshot push / `swarm(action="sync")` fetch back.
- **Multi-session isolation**: one Pi Swarm server can serve several concurrent coordinator sessions. Pass `session_id` and `swarm_id` to keep sessions from colliding.

### MCP tools

| Tool | Purpose |
| --- | --- |
| `swarm` | Manage the swarm: `title`, `add`, `status`, `nodes`, `models`, `model`, `sync`, `kill`. |
| `swarm_post` | Post a message to the shared board, with `@mention` routing. |
| `swarm_read` | Read board posts since a given sequence number. |
| `swarm_wait` | Wait for board activity or worker settlement without polling. |
| `swarm_panel` | Open or focus the live side panel (Antigravity only). |

## Side panel preview

Preview the bundled side panel UI outside Antigravity:

```bash
npm run preview:ui
```

## Development

```bash
npm install
npm run build:ui      # rebuild dist/panel.html after editing ui/
npm run check:ui       # verify dist/panel.html is up to date
npm run check:hygiene  # scan for private strings and emojis
npm test               # unit and mock-RPC integration tests
npm run test:panel     # panel UI and MCP tests
npm run test:all       # all of the above
npm run check          # hygiene check, UI freshness check, and full test suite
```

`test/scale-52.test.mjs` is a deterministic stress test that spins up a 52-agent, 3-tier swarm (using the mock `pi` binary, no real API calls) to exercise `PI_SWARM_MAX_WORKERS`, `PI_SWARM_SPAWN_CONCURRENCY`, and `PI_SWARM_MAX_CONCURRENT_TURNS` together under load. Run it directly with `node --test test/scale-52.test.mjs`, or as part of `npm test`.

`dist/panel.html` is a prebuilt, single-file UI bundle tracked in Git, so plugin users need no build step. If you change files under `ui/`, run `npm run build:ui` and commit the updated `dist/panel.html`. Continuous integration verifies freshness with `npm run check:ui`.

## Troubleshooting

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md#troubleshooting) for details on:

- The `pi` CLI not being found.
- Worker request timeouts.
- Using `share` or `branch` workspace modes outside a Git repository.
- A stale `dist/panel.html`.
- IPC socket issues on Windows or POSIX systems.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](SECURITY.md).

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for a component-level overview.

## License

MIT. See [LICENSE](LICENSE).
