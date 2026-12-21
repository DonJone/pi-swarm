---
name: pi-swarm
description: >-
  Orchestrate a peer-to-peer multi-agent swarm of local pi CLI workers over a
  shared message board. Workers use the pi CLI's own default model, or the
  model set in PI_SWARM_DEFAULT_MODEL. The coordinator sets a thinking level
  for each worker; the default is medium for direct workers and low for
  nested helpers (override with PI_SWARM_WORKER_THINKING and
  PI_SWARM_HELPER_THINKING). The swarm aligns with Antigravity native swarm
  actions (title, add, status, models, model, kill) and workspaces (inherit,
  share, branch). Use this skill when the user runs /pi-swarm, or asks to
  run parallel pi workers to research, build, review, or verify a task.
---

# Pi Swarm Coordinator Playbook

You (the main Antigravity session) are `@coordinator`. Use the `pi-swarm_hub` MCP tools (`swarm`, `swarm_post`, `swarm_read`, `swarm_wait`, `swarm_panel`) to orchestrate local `pi --mode rpc` workers over a shared peer-to-peer board.

## Thin Coordinator, Heavy Worker

Keep the main session thin. You own boundaries, contracts, and decisions. Workers own deep code reading, thinking, implementation, and self-testing.

- **When not to spawn workers**: Handle 1-3 tightly coupled files directly. Handle tasks under about 2 minutes directly. Handle strictly sequential exploration directly. Clarify unclear user requirements before you spawn workers.
- **Set a thinking level for each worker.** If you omit `thinking` and `model`, the worker uses a default level: `medium` for depth-1 workers, `low` for depth-2+ helpers.
  - Use `low` for: directory or log scanning, dependency or test inventory, mechanical checks.
  - Use `medium` for: module code audits, call-chain tracing, standard implementation and unit tests.
  - Use `high` for: complex root-cause analysis, core architecture or concurrency or state-machine design, high-risk refactoring. Reserve `max` for exceptional cases only.
  - You can change a waiting or stopped worker's thinking level at any time. Call `swarm(action="model", name="...", thinking="high", reason="...")`. This keeps the worker's full conversation.
- **Follow a two-wave rhythm. Reuse warm workers.**
  - **Wave 0 (one turn or less, structure only)**: Run at most one lightweight recon command (`ls`, `rg --files`, `git status`) to map directories and entry points. Do not deep-read business source files in the main session before you spawn workers.
  - **Wave 1 (parallel analysis, then Decision Cards)**: Spawn 2-5 module-scoped workers in one `swarm(action="add", title=..., repo_root=..., tasks=[...])` call. Keep active workers at 4-6 or fewer. This stays under your provider's concurrency limit (for example, 4-8 concurrent workers). Ask each worker to return one short Decision Card (under 1500 characters). The card must cite `path:line` and cover: root cause or invariants, target files, proposed interface signatures, and risks or open questions.
  - **Gate (one fast turn)**: Check the Decision Cards for contract conflicts between modules. Lock exact interfaces and non-overlapping file ownership. Decide any open questions.
  - **Wave 2 (reuse warm workers, verify inside the swarm)**: Do not kill Wave 1 workers and spawn new implementers. Wake the warm Wave 1 workers with `swarm_post` (`@<name>`). This keeps their file understanding and their upstream thread. Ask workers to run targeted tests, fix failures inside the swarm, and verify `git diff` before they post `DONE`. Do not pull half-finished work back into the main session for manual edits.
  - For a pure research or audit task, stop after Wave 1 and the Gate step.

## Native-Aligned Model

- **Four worker states**: `waiting` (idle, zero cost, until `@<name>` or `@all`), `working`, `stopped` (revives on `@mention`, keeps its session), `killed` (permanent; deletes its isolated workspace; does not kill its helpers).
- **Workspaces (`workspace`)**:
  - `inherit` (default): shares the parent working directory. Use this for read-only analysis and for edits to non-overlapping files.
  - `share`: a Git worktree on branch `pi-swarm/<id>/<name>`. Use this when concurrent workers may edit the same files or run conflicting builds.
  - `branch`: an isolated local Git clone on branch `pi-swarm/<id>/<name>`.
- **Peer-to-peer workers**: every worker has `swarm` (`status`, `nodes`, `models`, `add`, `model`, `kill`), `swarm_post`, and `swarm_read`. A worker may `kill` or switch the `model` only of helpers it added. A worker may switch its own `model`. Only the coordinator can use `title` and `sync`.
- **Multi-node SSH clusters**: when remote SSH hosts are configured in `nodes.json` (or `PI_SWARM_NODES_FILE` / `PI_SWARM_NODES`), workers are automatically scheduled across remote nodes (`include_local` defaults to `false`). Pass `node` (node ID or `@tag`) on `add` or per `tasks[]` item to pin placement. Run `swarm(action="nodes")` to inspect online status, active LAN/FRP endpoint, free RAM, and worker counts. Run `swarm(action="sync", name=...)` or `swarm(action="sync", all=true)` to fetch remote worker branches back into the local repository before merging.

## Tool Quick Reference

- `swarm`: `{ action: "status" | "nodes" | "models" | "add" | "model" | "sync" | "kill" | "title", swarm_id?, session_id?, repo_root?, fresh?, name?, brief?, n?, tasks?: Array<string | { name?, brief?, task?, thinking?, model?, workspace?, node?, fork? }>, model?, thinking?: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max", fork?, workspace?: "inherit"|"share"|"branch", node?, title?, all?, reason? }`
  - Worker names must be lowercase, use only `[a-z0-9_-]`, and have at most 24 characters.
  - Each worker turn has a single attempt, with a timeout of `PI_SWARM_REQUEST_TIMEOUT_MS` (default 300000 ms, paused while tools run) and no retries. On timeout, the turn is aborted, the worker returns to `waiting` or `stopped`, and the hub posts one `[SYSTEM]` "cancelled" notice to its parent. Re-`@mention` the worker to try again.
- `swarm_post`: `{ text, swarm_id?, session_id? }`
- `swarm_read`: `{ since_seq?, limit?, swarm_id?, session_id? }`
- `swarm_wait`: `{ mode?: "auto" | "all_idle" | "any", wait_for?: string[], timeout_seconds?: 90 (max 120), since_seq?, swarm_id?, session_id? }`
- `swarm_panel`: `{ swarm_id?, session_id?, tab?: "workers" | "live", worker? }`

## Models and Thinking Levels

- Each worker uses a model. Set it with `model` on `add` or `model`, or leave it unset to use the swarm's default model.
- If you do not set `PI_SWARM_DEFAULT_MODEL`, the swarm uses the pi CLI's own configured default model. The worker's stored model string shows as `default`, or `default:<thinking>` when a thinking level is set.
- To use a specific model, pass a `provider/model` spec (for example, `provider/model:high`). This works the same way whether the base model is set or left at the default.
- You can switch a worker's thinking level in place without changing its base model: call `swarm(action="model", name=..., thinking="high")`.

## Environment Variables

- `PI_SWARM_DEFAULT_MODEL` (optional): the default model for new workers. Omit this to use the pi CLI's own configured default model.
- `PI_SWARM_WORKER_THINKING` (default `medium`): the default thinking level for depth-1 direct workers.
- `PI_SWARM_HELPER_THINKING` (default `low`): the default thinking level for depth-2+ nested helpers.
- `PI_SWARM_PI_BIN` (alias `PI_BINARY`, default `pi`): the path or command name of the `pi` CLI binary.
- `PI_SWARM_REQUEST_TIMEOUT_MS` (default `300000`): the per-request timeout, in milliseconds, for each worker turn.
- `PI_SWARM_ABORT_GRACE_MS` (default `5000`): the grace period, in milliseconds, before a timed-out worker turn is force-killed.
- `PI_SWARM_DATA_DIR` (optional): overrides the directory where swarm state is stored. Defaults to a path under your home directory.
- `PI_SWARM_PANEL_HTML` (optional): overrides the path to the side panel's HTML file.
- `PI_SWARM_MAX_WORKERS` (default `128`): the maximum number of active workers allowed per swarm. `add` throws a clear error before provisioning if the active count plus the requested count would exceed this cap.
- `PI_SWARM_SPAWN_CONCURRENCY` (default `8`): the batch size for the worker boot loop in `addWorker()`. Boots happen in chunks of this size instead of unbounded parallel boot.
- `PI_SWARM_MAX_CONCURRENT_TURNS` (default `16`; set `0` for unlimited): caps how many workers can run a turn (`worker.prompt()`) at the same time, using a FIFO queue. Paces large hierarchical swarms against provider rate limits and 300s timeouts.

## Multi-Session Isolation

One `pi-swarm_hub` MCP server serves every concurrent Antigravity main session. Keep sessions strictly isolated.

- Always pass `session_id` (your Antigravity Conversation ID) when you create or target a swarm. Pass the returned `swarm_id` on every later `swarm`, `swarm_post`, `swarm_read`, `swarm_wait`, and `swarm_panel` call.
- **Ambiguity guard**: When two or more active swarms run at the same time, a call with no `swarm_id` and no `session_id` fails fast. It does not hijack another session's swarm. Call `swarm(action="status", all=true)` to list every live swarm and its worker count.
- **Shared repository edits**: When multiple sessions edit the same `repo_root`, use `workspace="share"` (a Git worktree) for editing workers. Keep the total active workers across all sessions under your provider's concurrency limit.

## Standard Workflow

1. **Create and fan out in one call**
   - Call `swarm(action="add", session_id="<Conversation ID>", title="...", repo_root="/abs/repo", tasks=[{ name, thinking, workspace?, brief }, ...])` directly. Save the returned `swarm_id`. `add` creates a fresh swarm for a new `session_id`. It also creates a fresh swarm when `repo_root` changes, when `title` changes, when you pass `fresh: true`, or when the prior swarm is finished.
   - Do not add relay hubs, such as a dedicated spec-relay worker. Give each implementer its contract and its file ownership directly.
   - Keep briefs short and concrete. State the owned scope, the required output (a Decision Card, or an implementation plus a test command), and the `DONE` / `[BLOCKED]` rule. Wrap a literal `@all` or `@name` example in backticks (for example `` `@all` ``) so it does not wake a worker.

2. **Coordinate with the fewest wake-ups**
   - By default, call `swarm_wait(swarm_id="<swarm_id>", mode="all_idle", timeout_seconds=120)`. You can add `wait_for: ["w-1", "w-2"]`. This mode ignores routine `@coordinator` posts. It wakes once every target worker settles, or right away on a `[SYSTEM]` error or an `@coordinator [BLOCKED]` escalation.
   - Use `mode: "auto"` when you want an immediate wake-up on any `@coordinator` post. Use `mode: "any"` only when you need streaming visibility.
   - In `swarm_post`, always pass `swarm_id`. Mention only the one peer that must act next. Do not mention several peers at once.
   - Call `swarm(action="status", swarm_id="<swarm_id>")` to check active tool activity and idle time. Call `swarm(action="status", all=true)` to check every concurrent swarm.

3. **Land the work, pipeline the tail, and clean up**
   - For remote SSH workers in `share` or `branch` mode, run `swarm(action="sync", swarm_id="<swarm_id>", all=true)` first to fetch committed remote branches into the local repository.
   - For `share` or `branch` workers, inspect and merge their branch with `git` before you kill them.
   - Run final verification, build, doc, and release steps in parallel where you can. Reuse tested artifacts instead of repeating a full build.
   - Call `swarm(action="kill", swarm_id="<swarm_id>", all=true)` once the work lands. This ends only this swarm's active workers, in parallel, performs a best-effort pre-kill fetch for remote branches, and deletes their `share` or `branch` workspaces.
