# MCP server

AgentPulse ships a [Model Context Protocol](https://modelcontextprotocol.io) server so an external AI coding agent (Claude Code, Codex CLI, or any MCP-compliant client) can observe and orchestrate your fleet directly, without going through the dashboard. It talks stdio, wraps the same `/api/v1` REST surface the dashboard uses, and authenticates with a scoped AgentPulse API key.

The MCP server also ships as a standalone, publishable npm package — **[`@craze0/agentpulse-mcp`](../packages/agentpulse-mcp/README.md)** — so it can be installed and run (`npx @craze0/agentpulse-mcp serve`) against any AgentPulse instance without cloning this repo. This doc remains the canonical in-repo reference (tool catalog, security posture); the package README covers publish-specific concerns (supply-chain pinning, typosquat guidance).

Implementation: `packages/agentpulse-mcp/src/` (client, server, scopes, errors, output caps, tool registration, resources, install, cli). CLI entry points: this package's own `agentpulse-mcp serve|install`, and — from a checkout — `bin/cli.ts`'s `mcp serve` / `mcp install` subcommands (a thin shim over the package). Shipped under ticket AGEN-12.

## Quickstart

```bash
# Mint an observe-only (read-only) key and print client config — the default, safe choice
agentpulse mcp install --mint my-agent

# Mint a manage-scoped key that can also launch/steer/decide (see Security below first)
agentpulse mcp install --mint my-agent --orchestrate

# Reuse an existing key instead of minting a new one
agentpulse mcp install --key ap_your_existing_key

# Point at a remote AgentPulse instance
agentpulse mcp install --mint my-agent --url https://agentpulse.example.com
```

`mcp install` never writes files for you — it prints three ready-to-paste blocks (Claude Code one-shot command, `.mcp.json`, Codex `config.toml`) plus an `export AGENTPULSE_API_KEY=...` line. Copy what you need. Reusing `--key` runs a preflight against `/auth/me` first and refuses to print a config for a key that doesn't actually hold the scope you asked for (e.g. `--orchestrate` with an observe-only key).

To run the server directly (e.g. because you already have a key and want to write the client config by hand):

```bash
agentpulse mcp serve
```

It reads `AGENTPULSE_URL` (defaults to `http://localhost:3000`) and `AGENTPULSE_API_KEY` from the environment and speaks MCP over stdio.

## Client setup

### Claude Code

One-shot registration:

```bash
claude mcp add --transport stdio agentpulse --env AGENTPULSE_URL=https://agentpulse.example.com --env AGENTPULSE_API_KEY=ap_your_key -- npx -y @craze0/agentpulse-mcp@<version> serve
```

(`mcp install` prints this with `<version>` resolved to the exact pinned release — see **Security** for why the pin matters. `bunx` works identically in place of `npx` if you prefer Bun.)

Or a project-scoped `.mcp.json` (safe to commit — it expands `${AGENTPULSE_API_KEY}` from your shell, never inlines the key):

```json
{
  "mcpServers": {
    "agentpulse": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@craze0/agentpulse-mcp@<version>", "serve"],
      "env": {
        "AGENTPULSE_URL": "https://agentpulse.example.com",
        "AGENTPULSE_API_KEY": "${AGENTPULSE_API_KEY}"
      }
    }
  }
}
```

Claude Code also gets 3 read-only `@`-mentionable resources: `agentpulse://sessions`, `agentpulse://sessions/{sessionId}`, `agentpulse://digest`.

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.agentpulse]
command = "npx"
args = ["-y", "@craze0/agentpulse-mcp@<version>", "serve"]
env = { AGENTPULSE_URL = "https://agentpulse.example.com" }
env_vars = ["AGENTPULSE_API_KEY"]

# --orchestrate only:
default_tools_approval_mode = "writes"
```

`default_tools_approval_mode = "writes"` is emitted automatically by `mcp install` whenever the minted/reused key can orchestrate (`manage` scope). See **Security** below for why this line matters — Codex ignores Claude Code's confirmation mechanism entirely, and this is the only real gate it has.

## Tool catalog

12 read tools require `observe` (register for both observe- and manage-scoped keys). All are `readOnlyHint:true`.

| Tool | Wraps | Notes |
|---|---|---|
| `list_sessions` | `GET /sessions` | Filterable by status/agent type/project/operational state; each row includes a `managed` boolean and (when the server supports it) `operationalStatus`. `agent_type` accepts `claude_code`, `codex_cli`, `copilot_cli`, or `opencode` (Copilot CLI and OpenCode are observed only). `operational` filters by the derived waiting/working/idle/error state (AGEN) rather than the raw lifecycle `status` — a server predating this filter ignores the param and returns its normal unfiltered page. `owner` scopes the list and its `total` to one owner's sessions: `me` (the user the key belongs to), a user id, `unassigned` (no owner, no recorded key), `service` (no owner, reported by a key) or `all` (the default); each row carries `ownerUserId` and `ownerKind`. A server predating owner scoping would ignore `owner` and answer with everyone's sessions, so when `owner` is anything but `all` the response must carry an `ownerScope` echo of the scope the server applied (`{kind, userId?}`; `me` echoes with the user id it resolved to), and the tool returns an error instead of the list when the echo is missing or is not the scope asked for. For `me` the server also refuses a key with no owning user. `host` narrows the list and its `total` to one machine by its exact name (case-sensitive) and `no_host` to the sessions with no machine at all (use one or the other); each row carries `machine`, the name the server files it under: the supervisor's host for a supervisor-launched session, else the name its relay reported, else null. A machine name is self-declared by whatever sent the events, so it is for display and filtering only and says nothing about who may see or change a session; a machine's sessions include any that only claim that name. A supervisor's host name is already readable by `observe` keys (`managedSession.hostName` on `GET /sessions/:id`), so `machine` on a row discloses nothing new. As with `owner`, the response must carry a `hostFilter` echo (`{kind: "all" | "unknown" | "host", host?}`) of what the server applied, and the tool returns an error instead of the list when a machine was asked for and the echo is missing or different (a server predating the filter ignores `host`), or when an echo claims a filter nobody asked for. A name with control characters or over 256 characters is rejected before any request. The orchestration tools below (`recommend_launch`, `create_template`, `list_templates`) accept only `claude_code`/`codex_cli` for their own `agent_type` fields — Copilot CLI and OpenCode can't be launched. An unrecognized `agent_type` filter value 400s with the rejected value and the allowed list (AGEN-44) rather than silently returning zero results; a server predating AGEN-44 still returns zero for that case. `tab` lists one of the dashboard's lists instead: `active`, `completed`, `archived`, or `recent` (finished, unarchived sessions last active within `window`: `24h`, the default, `7d` or `30d`, on the server's clock); `tab` can't be combined with `status` or `operational`, and `window` without `tab: "recent"` is refused before any request. A server predating `recent` answers 400 `invalid_tab`, never a wrong list. |
| `get_session` | `GET /sessions/:id` | Session detail + last 20 events (previews capped) + `managed` status. `session.nameSource` (`"user"`\|`"native"`\|`"generated"`) and `session.nativeName` report whether the session's name was manually renamed, pulled from the agent, or generated; `list_sessions`' compact rows omit both. Also carries the acknowledgement-model fields (AGEN) — `lastAgentTurnCompletedAt`, `lastUserAcknowledgedAt`, and the derived `operationalStatus` (`"waiting"`\|`"working"`\|`"idle"`\|`"error"`\|`"completed"`) — `list_sessions`' compact rows include `operationalStatus` too (same field), but omit `lastAgentTurnCompletedAt`/`lastUserAcknowledgedAt`. |
| `get_session_timeline` | `GET /sessions/:id/timeline` | Paginated event timeline, independent of `get_session`'s 20-event trim. |
| `get_event_context` | `GET /sessions/:id/events/:eventId/context` | Events immediately around a given event id. |
| `get_session_claude_md` | `GET /sessions/:id/claude-md` | The CLAUDE.md content stored for a session. |
| `get_stats` | `GET /sessions/stats` | Dashboard KPI stats, plus the four operational counts (AGEN): `operational.{waiting,working,idle,error}`. `owner` (same values and the same echo requirement as `list_sessions`) scopes every count to that owner's sessions; the response carries `ownerScope` and `total` (every session in the applied scope). `host` / `no_host` (same values and the same `hostFilter` echo requirement as `list_sessions`) scope every count to one machine and combine with `owner`. The response also carries `completedToday` / `failedToday` (sessions that ended today, by outcome) and `launchesToday`, with `todayStartsAt` (the server's local midnight, as an ISO instant) saying which day "today" is; a server that predates them omits them. `recentCounts` (`{"24h", "7d", "30d"}`) counts the finished sessions in each Recent window, the same sets `list_sessions` with `tab: "recent"` returns; absent on an older server. |
| `get_usage_summary` | `GET /sessions/usage` | Token usage and an estimated cost by model (AGEN-164). `owner`, `host` / `no_host` and the same echo requirements as `get_stats`; `days` (1 to 90, default 30) bounds the window by when a session's usage last changed. Costs are estimates from published list prices, never a bill; models with no published price count tokens only (`unpricedTokens`), and `costLowerBound` means a cost is a floor. Only sessions the caller may read are counted. `degraded: true` means the totals are unavailable. `list_sessions` rows and `get_session` also carry `usage` when a session has any. |
| `search` | `GET /search` | Full-text across sessions/events. `agentType` filter validated the same way as `list_sessions` (AGEN-44). |
| `get_session_intelligence` | `GET /ai/sessions/:id/intelligence` | AI health classification (requires AI enabled on the server). |
| `get_digest` | `GET /ai/digest` | Cross-session daily digest by project. |
| `get_ai_status` | `GET /ai/status`, optionally `GET /ai/diagnostics` | Diagnostics are opt-in (`include_diagnostics: true`) — fetching them emits a `watcher_run_queued` metric on the server, so routine polling should leave it off. |
| `list_projects_summary` | `GET /projects/summary` | Observe-safe project list: `id`/`name`/defaults, with `githubRepoUrl` reduced to `origin`+`pathname`. Narrower sibling of the manage-only `list_projects` below. |
| `get_update_status` | `GET /capabilities` (`.update`) | Whether a newer AgentPulse release exists for the server: `current`, `latest`, `state` (`available`, `security`, `current`, `current_pulled`, `below_minimum`, `unverified`, `disabled`), `stale`, `severity`, `checkedAt`; a `manage` key or an admin also gets `installKind`, `track`, `lastResult` (`not_published` means no signed release information exists yet) and `localApply`. Every field is copied and checked (versions must be release versions). Read-only: there is no MCP tool that checks now, starts an update or turns on automatic updates, because an agent's own config can hold a `manage` key. A server that predates the update check answers `{ "state": "unknown" }`, not an error. |

More read tools require `manage` — their REST DTOs carry secrets or operator-authored content, so they're excluded from the `observe` tier (see Security):

| Tool | Wraps | Why manage-only |
|---|---|---|
| `list_templates` / `get_template` | `GET /templates`(`/:id`) | DTO carries `env` (may hold credentials). `list_templates`' `agent_type` filter is validated the same way as `list_sessions` (AGEN-44). |
| `list_launches` / `get_launch` | `GET /launches`(`/:id`) | DTO carries `env`, `launchSpec`, and `claimToken`. |
| `get_inbox` | `GET /ai/inbox` | `action_*` items can embed launch `env`/`claimToken` payloads. HITL items carry `promptHash` and `approvable`. **Team mode:** you see the items of sessions you own, unowned ones, and (admins) everything; action requests are admins' only. A key with no owner sees nothing and the answer carries a `notice` saying so (use a key owned by a person, or keep it as an admin service key). |
| `list_analysis_runs` | `GET /ai/analysis/runs` | Manage tier. Analysis reports you can see: status, time range, session count, error code. `kind: "worklog"` lists the daily work-log runs instead (adds `worklogDate` and `noSessions`). **Metadata only**: the report and log text is for a signed-in person on the dashboard. Needs AI and the `analysisReports` Labs flag. |
| `get_analysis_run` | `GET /ai/analysis/runs/:id?view=meta` | Manage tier. One report's counts and codes per session id (included, exclusion reason, events and actions read) and its cost. Never text, names or machines. A hidden or purged report answers as a tombstone. |
| `list_projects` | `GET /projects` | DTO carries arbitrary operator-set `notes`/`metadata` and a `githubRepoUrl` that may embed userinfo credentials. Need only the id/name/defaults? Use the observe-scoped `list_projects_summary` above instead. |
| `list_pending_approvals` | `GET /sessions/:id/approvals` | A managed session's open approvals, Codex's or a continued Claude Code session's: commands, file changes, and for Claude web fetches and reads outside its directory (closed ones are dropped), each with a preview cut to 4 KiB, its `presentationHash`, whether it is approvable and why not, the time left, and the host's state. Returns the fixed message "This AgentPulse server doesn't support approvals for managed sessions" on a server that predates the routes. The text a person sees in full is in the dashboard. Team mode: the session's owner or an admin. For an MCP tool call on a continued Claude session (AGEN-121) the approval has `requestKind: "claude_tool"` and a preview of `tool: "mcp"` with `target` as `server/tool` (neither part contains a slash); the input and the raw tool name are in the dashboard's card, not in the list. Starting a helper (AGEN-120) is a `claude_tool` approval with `preview.tool: "Agent"` and `preview.target` the helper type; a request a subagent made carries `preview.fromSubagent: true`, and `notApprovableReason` can be `custom_agent` or `nested_agent`. Declining works as for any approval; there is still no accept. |
| `list_hosts` | `GET /api/v1/admin/supervisors` | Admin router; used to pick `requested_supervisor_id` for `launch_agent`. Each host may carry `excludeRulesState`: `"invalid"` when the exclude file on that host has an error and its supervisor is sending no session data until it is fixed, otherwise `null` or absent (the server keeps no other state). Each host may also carry `outbox` (a host's offline outbox as it last reported it): `{ pending, oldestPendingAt, lastFlushAt, lastFlushDelivered, lastFlushLost }`, with `pending` the reports the host is holding for when the server is reachable and the last four describing its most recent catch-up. It is absent when the host has nothing to show or runs an older supervisor. **It is the last value the host reported and is never aged by the server**: read it only while the host's `heartbeatLeaseExpiresAt` is in the future, or you will report a catch-up that ended long ago (or never finished, if the host is gone). Session events (`get_session`, `get_session_timeline`, `get_event_context`) may carry `occurredAt`, when the sending supervisor says the event happened; it is omitted when unknown and is display only, so order by `id`, not by it. An event replayed after an outage has `createdAt` later than `occurredAt`; `occurredAt` can run backwards across such events. |

14 tools require `manage` and mutate state. All except the two advisory ones carry `_meta["anthropic/requiresUserInteraction"]` (rUI):

| Tool | Wraps | Notes |
|---|---|---|
| `recommend_launch` | `POST /launches/recommendation` | Advisory, side-effect-free. No rUI. |
| `preview_template` | `POST /templates/preview` | Simulates resolving a template into a launch spec. Side-effect-free. No rUI. |
| `launch_agent` | `POST /launches` (+ `GET /templates/:id` + `POST /templates/preview` when launching by `template_id`) | Spawns a real agent process. rUI. The REST route (like `POST /templates/preview`) requires `Content-Type: application/json`; the package sends it. Exactly one of `template_id` alone, or `template`+`launch_spec` together — partial combinations are rejected. |
| `prompt_session` | `POST /sessions/:id/prompt` | Sends a prompt to a live agent. A Claude session gets it as if typed into its terminal (or as a headless follow-up turn); a **managed Codex session** gets a new turn on its Codex thread, under the launch's approval policy and sandbox (the call sends no override of either), and any approval it needs appears as the approval card. rUI. Managed sessions only. The call returns once the prompt is queued. Refusals before that: `409 host_offline`, `host_gone`, `host_upgrade_required` (the host's supervisor predates Codex prompts) and `managed_state_not_continuable` (a Codex session whose host restarted: its process is gone, start a new session), and `400` with reason `control_busy` when the session's control lock is held. The host's own refusals come later, on the control action (`status: failed` with an `error`, in `get_session`'s `controlActions`): a Codex turn is still running (`Codex hasn't ended its current turn`), the last prompt may still be running, or the Codex process is gone. Nothing queues a prompt until a turn ends, so send it again. |
| `stop_session` | `POST /sessions/:id/stop` | Stops a live agent's process. rUI. Managed sessions only. A Claude session started in a terminal is refused (`stop_not_supported`). |
| `stop_session_turn` | `POST /sessions/:id/interrupt` | Ends what a continued Claude session is doing and keeps the session open (nothing is signalled; the process stays and can take the next prompt). rUI. Only a continued session with a running turn: other sessions get `interrupt_not_supported`, an idle one `no_turn_running`. Owner or admin in team mode; 6 a minute per caller. The turn's open approvals close as stopped (`turn_stopped`) and can't be answered. A host that predates it is refused `host_upgrade_required`; a stopped turn reads IDLE, not as a failure. |
| `retry_launch` | `POST /sessions/:id/retry` | Re-launches a session's original request as a new one. rUI. Managed sessions only. |
| `update_session` | `PUT /sessions/:id/{notes,rename,pin,archive}` | One or more fields per call; each field applies independently. rUI. Result reports per-field `applied`/`failed`; only errors if every requested field failed. |
| `create_template` / `update_template` | `POST /templates`, `PUT /templates/:id` | rUI. |
| `delete_template` | `DELETE /templates/:id` | rUI + `destructiveHint`. |
| `decide_hitl` | `POST /ai/inbox/hitl/:id/decide` | Approve/decline/reply-with-custom-prompt a single HITL request. **Approve and custom send the prompt to the agent**: on a managed session it is queued as a prompt (the answer's `delivery` is `queued`), including on a managed Codex session, where it starts a turn on the Codex thread. A session that can't take it (`prompt_not_deliverable`, whose `reason` can also be `host_upgrade_required` or `managed_state` for Codex, `stale_proposal`, `launch_missing`) changes nothing and leaves the request open; A busy session (`prompt_not_deliverable` with reason `control_busy`) is safe to retry. An approve needs `prompt_hash` (the inbox item's `promptHash`): only the exact prompt you reviewed is sent. rUI. |
| `decline_approval` | `POST /sessions/:id/approvals/:approvalId/decision` (`decline`) | Declines one pending approval of a managed Codex session or a continued Claude Code session: the command isn't run or the files aren't written, and the agent is told. Needs the host connected (`host_offline`/`host_gone` otherwise; the request is declined at its deadline). Single-item. rUI. **There is no accept tool, on purpose** (below). |
| `decide_action_request` | `POST /ai/action-requests/:id/decide` | Approve/decline a single pending action request. **Team mode: admins only** (403 `admin_required` otherwise); a session's owner acts directly through the owner-checked stop, archive and delete routes. rUI. |

"Managed sessions only" means AgentPulse rejects the call with `"Session is not managed."` for any session the server isn't holding a live process for (hook-observed-only sessions).

### Team mode (AGEN-64)

When the server runs in team mode (see the README's "Teams" section), a key's authority follows its owner:

- **A key a person owns acts as that person**, with the role they have *now* (read with the key on every request, so demoting an admin takes admin power from their keys at once). `agentpulse mcp install --mint`, run with a key a member owns, mints a key owned by that member.
- **An ownerless key (a service key)** acts as a member, even with `manage` scope, unless an admin has kept it as an *admin service key*. In solo mode an ownerless `manage` key keeps its old admin-equivalent authority. With `AGENTPULSE_MODE=team` set in the environment, existing ownerless `manage` keys become members until an admin lists them, so a tool or script using one for settings or key management now gets `403 admin_required`.
- **A key whose owner is disabled is refused**; one whose owner must still replace a generated password gets `403 password_change_required` until they do.
- **`observe` still reads everything.** Team mode records who owns a session; it doesn't hide anything. Every `observe` key reads every session's prompts, events, notes, names, hosts and launch outcomes. Filtering by `owner` is a view, not access control.
- **What `manage` can and can't do to other people's sessions.** `prompt_session`, `stop_session`, `retry_launch` and `launch_agent` aren't owner-checked: any `manage` key can use them on any managed session or host. A prompt to a Codex session runs under **that session's launch policy** (its approval policy and sandbox, set when it was launched), not the caller's, so the launch's policy and the approval card, not the key, are what limit what a prompt can make Codex do. `update_session` (notes, rename, pin, archive) needs the session's owner or an admin; a field the key's owner may not change comes back in the result's `failed` list. A launch that the host's supervisor refuses because the directory is excluded fails with the same generic message as a trusted-roots refusal, so the error doesn't say which it was (the server's own request-time check of the trusted roots is unchanged and still names the problem).
- **`list_sessions` and `get_stats` also take `host` / `no_host`** (a machine filter, see their rows above): a view, never access control, and the machine name is self-declared, so nothing should be decided from it.
- **`list_sessions` and `get_stats` take `owner`** (see their rows above), with the echo requirement: a server that predates owner scoping would silently answer with everyone's sessions, so the tool refuses an answer whose `ownerScope` doesn't match what it asked for. Use `me` for your own sessions; the server refuses it for a key with no owning user.
- **`get_session`'s `reportedByKey`** (the name of the key that first reported the session, and whether it is a service key) is returned only to `manage` callers, and in team mode only to an admin, the session's owner and the key's owner; for anyone else it is omitted entirely. The key's id is never returned.
- **`GET /users/directory`** answers `observe` keys: for everyone who can own something, `{ id, displayName, disabled, authSource }` and nothing else. It is a REST route; there is no MCP tool for it. Use it to turn a person into the user id that `owner` takes. The rest of `/users` (list, create, disable, reset password) is for admins, and every change refuses an API key outright.
- **`list_hosts`** returns `ownerUserId` per host, `excludeRulesState`, `outbox` (above) and `codexRateLimits` (AGEN-164: the host's Codex 5-hour and weekly windows as it last reported them, `{ windows: [{ windowMinutes, usedPercent, resetsAt }], observedAt }`; absent until the host reports one; like `outbox` it is the last value the host sent, so gate it on a live lease). Owning a host controls who may rotate or revoke it, not who may launch on it.

**`403 bad_origin` with authentication off.** A server run with `DISABLE_AUTH=true` answers only on `localhost`, an IP address or a name in its `PUBLIC_URL`, and refuses requests from other websites. Point `AGENTPULSE_URL` at one of those, or add the name to `PUBLIC_URL` on the server and restart it. The error carries the server's own message.

### What's deliberately excluded (and why)

These are never registered as tools, enforced by a drift-guard test that walks the live tool registry:

- **`delete_session`** (`DELETE /sessions/:id`) — irreversible cascade delete. Too destructive for a single confirmation.
- **`update_settings`**, **`create_api_key`** / **`revoke_api_key`**, **`enroll_supervisor`** / **`rotate_supervisor`** / **`revoke_supervisor`** — admin-plane mutations (settings, credentials, host enrollment). A manage-scoped MCP key is an orchestration credential, not an admin credential.
- **`accept_approval`** (or any way to accept a Codex approval) — the server accepts only from a signed-in person who has seen the exact text, and refuses every API key (`human_required`), an admin's included. `agentpulse mcp install` puts a `manage` key in an agent's own configuration, so an accepting tool would let an agent approve its own command. `decline_approval` and `list_pending_approvals` are the whole surface; the tool-invariants test walks the registry for an accept-shaped name.
- **`batch_decline`** — bulk destructive inbox action; no batch-approve exists either, so no batch tool was added for either direction.
- **`ask`** (`POST /ai/ask`) — the natural-language Ask surface can itself launch/mutate. Exposing it as one tool would collapse AgentPulse's per-tool confirmation model into a single opaque "do anything" tool.
- **`fork_session`** — the underlying route (`POST /sessions/:id/fork`) is a 501 stub; there's nothing to wrap yet.
- **`resume_session`** and any take-over tool — `POST /sessions/:id/resume` is real now (AGEN-115), and so is `POST /sessions/:id/bind`, but both refuse every API key (`human_required`), a `manage` key included: `agentpulse mcp install` puts one in an agent's own configuration, and a call starts a process on a machine and, for a take-over, captures a conversation. A person does it from the session page. `retry_launch` on a taken-over session is refused `409 retry_not_available`.
- **`get_session_tool_calls`** (`GET /sessions/:id/tool-calls[/:toolUseId]`, AGEN-123) — considered and left out (F23). Stored tool detail is up to 7 days of tool output, including file contents. An MCP client's key lives in an agent's own configuration, and an agent that has read a poisoned file or web page is one hop from asking that tool for everything else a session ran. The tool outcomes an agent may need (ran without asking, approved, declined, failed, stopped) are already in the timeline rows the read tools return. The detail routes accept a signed-in person only: every API key, a `manage` key and an admin-owned key included, is refused `human_required`. Revisit only with a per-key opt-in design.
- Channel read/CRUD, watcher/provider/risk-class/labs mutation, vector-search rebuild — all deliberately out of scope for Phase 1.

## Security

This is the load-bearing section. Read it before minting a `manage`-scoped key. (If you're running the standalone `@craze0/agentpulse-mcp` npm package, its README carries this section verbatim plus two publish-specific additions: exact-version-pin guidance for `--orchestrate`/`manage` installs, and a typosquat/canonical-source warning.)

`respond` is not an MCP tier. It is the mobile companion's scope (read, mark as seen, live updates); the MCP server registers tools only for `observe` and `manage`, so a `respond`-only key fails startup scope discovery with the same "neither observe nor manage" error as an ingest-only key. Its WebSocket closes with `4001` when the key is revoked (re-pair), `4003` when its authority changed such as a mode switch or a new key owner (reconnect), or `1011` when the server couldn't decide (reconnect). A key may hold at most 8 sockets at once; the next upgrade is refused with `429`.

**`requiresUserInteraction` (rUI) is a host-side convention, not a protocol-enforced gate.** AgentPulse stamps `_meta["anthropic/requiresUserInteraction"]: true` on every mutating tool. Claude Code's UI honors that flag and prompts you before running the tool. Codex CLI does not — and Codex's own global `approval_policy` setting does **not** gate MCP tool calls either (confirmed against [codex#15437](https://github.com/openai/codex/issues/15437); even `approval_policy = "never"` still let MCP writes through). The only real gate for Codex is the per-server `default_tools_approval_mode` key under `[mcp_servers.agentpulse]`, which `mcp install --orchestrate` emits as `"writes"` (auto-runs read-only tools, prompts before mutating ones). Any other scripted or headless MCP client honors neither mechanism unless you've built confirmation into it yourself — a mutating tool call executes immediately.

**A `manage`-scoped key is unattended, full operator control.** It can spawn and kill agent processes, inject prompts into a live session as if you'd typed them, and approve or deny items in the human-in-the-loop review queue — bypassing the human review that queue exists to provide. Mint `observe` (the default) unless you specifically need orchestration, and treat a `manage` key like a production infrastructure credential, not a convenience toggle.

**Session transcripts are visible to `observe` keys**, and may contain whatever the observed agent itself printed — including incidental secrets in `tool_input`/`tool_response` payloads. This is inherent to observability (AgentPulse doesn't redact agent-authored transcript content on this read path today) and is accepted as residual risk, not a bug. `observe` is only guaranteed secret-free at the *AgentPulse-held-credential* boundary (env vars, launch specs, claim tokens, HITL/action-request payloads) — those are the DTOs deliberately excluded from the observe tier, listed above.

**`rawPayload` shape (AGEN-16):** for hook tool and permission event rows (`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`PermissionRequest`/`PermissionDenied`), `rawPayload.tool_input` is omitted (`rawPayload.tool_input_in_column: true` marks it) — read the event's `toolInput` field instead, which always carries the same value. `rawPayload.tool_response` on a `PostToolUse`/`PostToolUseFailure` row is capped at 4,096 characters (`rawPayload.tool_response_truncated`/`tool_response_chars` when it was cut); the `toolResponse` field is capped tighter, at 2,000. No MCP tool in this package reads `rawPayload.tool_input` today, so this is informational for anyone building against the raw event shape directly.

**Point `AGENTPULSE_URL` only at a server you control.** The client sends your Bearer API key to whatever host that URL resolves to.

**`DISABLE_AUTH=true` plus a `manage`-scoped MCP key is no scope boundary at all.** Under `DISABLE_AUTH`, every caller (including the MCP server) is treated as fully authenticated with every scope. This combination is intended for trusted local use only.

### Hardening roadmap / known limitations

These are tracked follow-ups, not silently accepted gaps:

- **No env-var denylist on launch.** `launch_agent` and the underlying REST launch pipeline accept an arbitrary `env` map without rejecting known-dangerous names (`LD_PRELOAD`, `NODE_OPTIONS`, `*_PROXY`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, ...). Pre-existing on the raw `POST /launches` route; MCP makes it reachable in one natural-language-driven call instead of a manual POST.
- **No per-caller-tool attribution.** MCP-originated mutations record `requestedBy`/`requestedByUserId` exactly like any other API-key caller — `requestedBy: "api_key"` and `requestedByUserId` set to the key's owner (or `null` for an ownerless/service key) — because the MCP server authenticates with a Bearer API key like anything else hitting the REST API. There's no `origin: "mcp"` tag distinguishing an MCP-driven launch/prompt/decide from a raw `curl` using the same key in the audit trail. One exception to "who asked": on the launch row a take-over creates (AGEN-115), `requestedByUserId` is the **session's owner**, not the caller (so the readers that scope by it show the row to them); the person who took the session over is `metadata.boundByUserId` and the audit line. Don't read that field as the caller's id.
- **No rate limiting on mutating MCP tools.** Nothing currently throttles repeated `launch_agent`/`prompt_session`/etc. calls from a misbehaving or looping client.
- **No server-side HITL risk-threshold gate.** `decide_hitl`/`decide_action_request` let a `manage`-scoped key approve *any* HITL item, including ones a human would want to review personally for high-risk actions. **Approving now sends the prompt to the agent** (queued on a managed session whose host is connected); it is no longer only a record. In team mode the key still has to belong to the session's owner or an admin (a key with no owner is refused), and `control_busy` means nothing was sent and the call can be repeated.
- **No server-side recomputation of a submitted `launchSpec`.** `POST /launches` trusts the client-supplied `launchSpec` after reloading the template by id rather than recomputing it fresh — a pre-existing property of the shared launch route (the dashboard's own preview-then-post flow has the same shape), surfaced here because MCP is a new caller of it. One field is the exception: `launchSpec.launchCorrelationId` is always server-generated and the submitted value is silently ignored (see "Launch correlation ids" below) — every other field in `launch_spec` is still trusted as-submitted.

### Launch correlation ids

`launch_spec.launchCorrelationId` is an optional field on `launch_agent`'s input schema — still accepted when present (so `preview_template`'s output can be passed straight through unchanged), but the server never honors a caller-supplied value: `POST /launches` always mints a fresh one and the tool's own schema description says so. Earlier, a `manage`-scoped caller could set this field to an existing or guessed-future session id and have that session silently attached to its launch on the session's next `SessionStart`, hijacking ownership (queued prompt/stop actions become claimable by the attacker's supervisor). No legitimate caller — including `launch_agent` itself — ever needed its own value honored, so the fix is a silent server-side override rather than a new input-validation error. Read the authoritative id from the returned `launchRequest.launchCorrelationId`.

### Remote / SSO deployments

No Kubernetes manifest changes are needed to use the MCP server against a remote, SSO-fronted AgentPulse instance. It authenticates with the same Bearer-token edge bypass the dashboard's hook ingestion already uses (`PathPrefix(/api/) && HeaderRegexp(Authorization, Bearer ap_.*)`), so an MCP client pointed at `https://agentpulse.example.com` works without touching Traefik or Authentik configuration. The client canonicalizes `AGENTPULSE_URL` to `<origin>/api/v1` — pointing it at an `/app-api/v1` base (the browser-facing mount) gets rewritten with a stderr warning, since that path is not covered by the Bearer bypass and would hit forwardauth on a remote deployment.

## Related

- Standalone npm package: [`packages/agentpulse-mcp/`](../packages/agentpulse-mcp/README.md) — publish-ready `@craze0/agentpulse-mcp`, installable outside this repo
- Ticket: AGEN-12
- Plan (original MCP server): `thoughts/shared/plans/2026-07-22-deliver-mcp-server.md`
- Plan (package extraction): `thoughts/shared/plans/2026-07-23-deliver-agentpulse-mcp-package.md`
- Code: `packages/agentpulse-mcp/src/`, `bin/cli.ts` (in-repo shim), `src/server/auth/route-scope-policy.ts`
