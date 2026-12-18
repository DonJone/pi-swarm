# Contributing to Pi Swarm

Thank you for your interest in improving Pi Swarm.

## Prerequisites

- Node.js 22 or later.
- The `pi` CLI installed and on your PATH (only required for `npm run test:live`).

## Setup

```bash
git clone https://github.com/DonJone/pi-swarm.git
cd pi-swarm
npm ci
```

## Development Workflow

- Build the side panel UI: `npm run build:ui`
- Watch-build during development: `npm run build:ui:dev`
- Preview the panel UI without a live swarm: `npm run preview:ui`

## Before You Submit a Pull Request

Run the full check suite:

```bash
npm run check
```

This runs the hygiene check, verifies the built UI bundle (`dist/panel.html`) is up to date, and runs the offline unit and panel test suites.

If you changed a file under `ui/`, run `npm run build:ui` and commit the updated `dist/panel.html`. The bundle is tracked in Git so plugin users need no build step.

## Code Style

- Use Simplified Technical English in code comments, commit messages, and documentation: short sentences, active voice, no idioms.
- Do not use Unicode emojis in code, comments, docs, or commit messages. Use a plain tag such as `[NOTE]`, `[DONE]`, or `[BLOCKED]` where a marker is useful.
- Do not hardcode a specific AI provider or model name. Model selection goes through `PI_SWARM_DEFAULT_MODEL` and the related environment variables described in `skills/pi-swarm/SKILL.md`.
- Do not hardcode a personal file path. Use a relative path or an environment variable (`PLUGIN_ROOT`, `PLUGIN_DATA`).

## Commit Messages

Use a short, clear summary line in Simplified Technical English, for example:

```
fix(workspace): reject paths outside the workspaces directory
```

## Pull Requests

- Keep each pull request focused on one change.
- Describe what changed and why.
- Link any related issue.
- Confirm `npm run check` passes before you request review.

## Reporting Bugs and Requesting Features

Use the issue templates under `.github/ISSUE_TEMPLATE/`.

## Security Issues

Do not file a public issue for a security vulnerability. See `SECURITY.md`.
