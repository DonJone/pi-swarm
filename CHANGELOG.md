# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Initial public release preparation: open-source packaging, CI workflow, and community health files (LICENSE, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue and pull request templates).
- Hygiene check script (`npm run check:hygiene`) to catch hardcoded private provider or model strings, personal file paths, and Unicode emojis before merge.

### Changed

- Removed hardcoded private provider and model defaults. Model selection now goes through `PI_SWARM_DEFAULT_MODEL` and related environment variables, with a fallback to the `pi` CLI's own configured default model.
- Removed personal and machine-specific file paths from documentation and configuration in favor of placeholders and environment variables.

## [0.1.0] - 2026-12-18

- Initial public open-source release of Pi Swarm: MCP server, Antigravity plugin integration, and MCP Apps side panel for peer-to-peer local `pi` CLI worker orchestration.
