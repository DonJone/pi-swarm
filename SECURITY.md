# Security Policy

## Supported Versions

This project is in early development (0.x). Only the latest released version receives security fixes.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

## Reporting a Vulnerability

Do not open a public GitHub issue for a security problem.

Report a vulnerability through GitHub private security advisories:

1. Go to the repository Security tab.
2. Select "Report a vulnerability".
3. Describe the issue, the affected file or component, and the steps to reproduce it.

We aim to acknowledge reports within 5 business days. We will share a fix plan or timeline after we confirm the issue.

## Scope Notes

Pi Swarm orchestrates local `pi` CLI worker processes and stores swarm state on local disk, under the configured plugin data directory. It does not send data to a remote server on its own.

Report any finding that lets one worker or workspace escape its intended directory, read or write files outside the configured data or workspace directory, or run an unintended shell command.
