# Security Policy

## Supported versions

Security fixes go into the [latest release](https://github.com/jstuart0/agentpulse/releases/latest). Older releases don't get backported fixes, so please upgrade before reporting if you can.

## Reporting a vulnerability

**Please don't share vulnerability details in public issues, discussions or pull requests.**

Report privately through GitHub: [open a private vulnerability report](https://github.com/jstuart0/agentpulse/security/advisories/new). Only you and the maintainers can see it.

If that form isn't available to you, [open an issue](https://github.com/jstuart0/agentpulse/issues/new) that says only that you'd like to report a security problem. Leave out the details, and a maintainer will arrange a private channel.

Please include:

- The affected version, and how you run it (local install, Docker or Kubernetes)
- Whether authentication is on, and whether the instance is in solo or team mode
- Steps to reproduce, or a proof of concept
- What an attacker could do, and what access they'd need first

Remove real API keys, tokens and private session content from anything you attach.

## What happens next

AgentPulse is maintained on a best-effort basis, so there's no guaranteed response time. We'll look into your report, keep you posted in the private thread, and publish an advisory when a confirmed vulnerability is fixed. We'll credit you unless you'd rather we didn't. Please keep the details private until a fix is out.

## Scope

This policy covers the code in this repository, including the server, dashboard, supervisor, relay, installers, deployment manifests and the `@craze0/agentpulse-mcp` package.

Report vulnerabilities in Claude Code, Codex CLI, Copilot CLI, OpenCode or your identity provider to their own maintainers. If AgentPulse's integration with one of them causes the problem, report it here.

Only test against instances you own or have permission to test.

## Running AgentPulse safely

- `DISABLE_AUTH=true` leaves the server without authentication. Use it only on your own machine, with the port bound to `127.0.0.1`.
- Turn authentication on and use HTTPS before making a server reachable from other machines.
- Give each API key only the scopes it needs. A `manage` key can launch and steer agents.
- Session history can hold sensitive text. Secret masking reduces the risk but can't catch everything, so protect the database and its backups.
