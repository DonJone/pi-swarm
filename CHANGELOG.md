# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-19

### Added

- Initial public release preparation: open-source packaging, CI workflow, and community health files (LICENSE, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue and pull request templates).
- Hygiene check script (`npm run check:hygiene`) to catch hardcoded private provider or model strings, personal file paths, and Unicode emojis before merge.
- Monochrome launch site and GitHub Pages CI deployment workflow (`9545d4e`).
- Scaling and concurrency controls for large swarms: `PI_SWARM_MAX_WORKERS`, `PI_SWARM_SPAWN_CONCURRENCY`, and `PI_SWARM_MAX_CONCURRENT_TURNS` env vars, with batched worker boot, a FIFO turn-dispatch queue, and additive `metrics` (`turns_completed`, `turns_failed`, `turns_timed_out`, `queued_wakes`, `peak_concurrent_turns`) on `status()`.
- MCP panel hardening: build-time SHA-256 Content-Security-Policy for `dist/panel.html`, explicit field whitelisting in the UI store (`normalizeSwarm`/`normalizeMember`/`normalizeMessage`), a path-containment check in `toFileUri()`, and `announce()`-based accessibility updates for worker status, kill/model-switch, and refresh actions.
- `.py` files are now included in the hygiene scan (`npm run check:hygiene`), closing a gap that previously let `scripts/build_site.py` go unchecked.
- Security, core, and scale test coverage: workspace confinement regression tests, non-owner kill/model denial tests, `PI_SWARM_MAX_WORKERS`/`PI_SWARM_MAX_CONCURRENT_TURNS` regression tests, and a new 52-agent 3-tier scale test (`test/scale-52.test.mjs`).

### Changed

- Removed hardcoded private provider and model defaults. Model selection now goes through `PI_SWARM_DEFAULT_MODEL` and related environment variables, with a fallback to the `pi` CLI's own configured default model.
- Removed personal and machine-specific file paths from documentation and configuration in favor of placeholders and environment variables.
- Unified the zh hero headline with the English display title (`9bd3fca`).

### Fixed

- `isBlockedMessage` no longer false-positives on instructional or inline-code text containing the literal string `[BLOCKED]` (for example "Will post DONE or [BLOCKED] once complete"), while still catching genuine `[BLOCKED] ...` / `BLOCKED: ...` escalations.
- A failed or timed-out worker wake no longer silently advances `last_read_seq`/`last_nudged_seq` past unread board messages; the prior values are restored on failure.
- `tools/call` now validates that `arguments` is a plain object and that all `inputSchema.required` fields are present, returning a clear `isError: true` result instead of failing deeper in a tool handler.

## [0.1.0] - 2026-12-18

- Initial public open-source release of Pi Swarm: MCP server, Antigravity plugin integration, and MCP Apps side panel for peer-to-peer local `pi` CLI worker orchestration.
