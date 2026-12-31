# AGENTS.md - AgentPulse

AgentPulse is the command center for AI coding agents across all your machines. It monitors, orchestrates, and manages Claude Code and Codex CLI sessions from a single dashboard with chat-style prompt history, session notes, templates, managed launches, and remote access from any device. GitHub Copilot CLI (dedicated hooks) and OpenCode 1.x/2.x (a plugin per line, `agent_type: "opencode"`) are also observed (badge, "Observed only" hint) but can't be launched or steered — see `LAUNCHABLE_AGENT_TYPES` below.

## Tech Stack

- **Runtime:** Bun
- **Backend:** Hono (HTTP framework)
- **Frontend:** React 19 + Vite + TailwindCSS
- **State:** 18 Zustand stores
- **Database:** SQLite (default) and PostgreSQL (production / multi-replica, v0.4.0+) via Drizzle ORM — set `DATABASE_URL=postgres://...` to opt into Postgres
- **Real-time:** WebSocket (native Bun) + 3s polling fallback
- **MCP:** Model Context Protocol server in `packages/agentpulse-mcp/` (`agentpulse mcp serve|install`); see `docs/MCP.md`
- **Linting:** Biome

## Commands

```bash
bun install              # Install dependencies
bun run dev              # Start dev server (API + Vite)
bun run dev:server       # Start API server only
bun run dev:web          # Start Vite frontend only
bun run dev:supervisor   # Start local supervisor only (watch mode)
bun run build            # Production build
bun run start            # Start production server
bun run check            # Run Biome linter
bun run check:fix        # Run Biome linter with auto-fix
bun run check:architecture  # Run all architecture guard scripts
bun run typecheck        # TypeScript type checking
bun run test             # Run test suite (bun test)
bun run test:watch       # Run tests in watch mode
```

## Project Structure

```
src/
  server/
    routes/       ~24 route files: ingest.ts, sessions.ts, settings.ts, auth.ts,
                  launches.ts, templates.ts, projects.ts, search.ts, setup.ts,
                  ask.ts, channels.ts, labs.ts, supervisors.ts, health.ts,
                  internal.ts, csp-report.ts, ingest-counters.ts,
                  agent-type-query.ts, ai-gates.ts, ai-inbox.ts,
                  ai-intelligence.ts, ai-providers.ts, ai-status.ts, ai-watcher.ts
    services/     ~22 service files + subdirs: ai/, ask/, channels/, projects/,
                  search/, templates/, util/, workspace/,
                  event-processor.ts, event-dedup.ts, event-dto.ts,
                  session-tracker.ts, session-ownership.ts, name-generator.ts,
                  telemetry.ts, settings-service.ts, labs-service.ts,
                  launch-dispatch.ts, launch-validator.ts, notifier.ts, ...
    db/           Drizzle schema (SQLite + Postgres, per-dialect), client, migrations
    auth/         API key auth (ingest/observe/manage scopes), forwardauth header trust middleware
    ws/           WebSocket pub/sub
  web/
    pages/        AskPage, DashboardPage, DigestPage, HostsPage, InboxPage,
                  LaunchDetailPage, LoginPage, ProjectsPage, SearchPage,
                  SessionDetailPage, SettingsPage, SetupPage, TemplatesPage
    components/   SessionCard, SessionGrid, StatusBadge, Layout, PlanTracker,
                  IntelligenceBadge, MarkdownContent, TopBar, WsStatusChip,
                  + subdirs: inbox/, session-detail/, settings/, templates/
    stores/       18 stores: ai-status-store, connection-store,
                  dashboard-scope-store, db-fingerprint-store, event-store,
                  inbox-signal-store, labs-store, projects-store,
                  prompt-draft-store, reachability-store, session-store,
                  session-list-store, summary-view-store, tabs-store,
                  ui-prefs-store, ui-variant-store, user-store, users-store
    hooks/        useWebSocket, useSessions
    lib/          api.ts (single API client), utils.ts (parseDate(), etc.)
  shared/         Shared types (session-state.ts, etc.)
  supervisor/     Local supervisor process (launch/control plane)
packages/
  agentpulse-mcp/ Standalone MCP server package (publishes to npm as
                  @craze0/agentpulse-mcp; or run it from a checkout
                  via `agentpulse mcp serve`/`install`)
deploy/k8s/       Kubernetes manifests (namespace, deployment, service,
                  ingressroute, middleware, networkpolicy, backup PVC, etc.)
deploy/overlays/postgres/  Kustomize overlay for Postgres-backed deployments
scripts/          setup-relay.sh, setup-hooks.sh, relay.ts, install-local.sh,
                  install-local.ps1, build-and-push.sh, statusline.sh,
                  check-installers.ts, smoke-parsers.ts, ai-live-test.ts
snippets/         CLAUDE.md/AGENTS.md snippets for semantic status reporting
(the anonymous telemetry collection worker is not in this repo: it lives in the
homelab repo's services/agentpulse-telemetry)
```

## Architecture

### Event Flow
```
Agent (Claude Code / Codex / Copilot CLI / OpenCode)
  → HTTP hook (Claude Code), detached command hook (Codex, Copilot) or in-process plugin (OpenCode) — async, never blocks agent
  → localhost relay (if remote setup)
  → POST /api/v1/hooks
  → Event Processor (detect agent type, upsert session, store event)
  → DB + WebSocket broadcast
  → Dashboard UI (real-time updates)
```

### Auth (two modes)
- `DISABLE_AUTH=true` — No auth, all endpoints open (default for local use). The API still answers `403 bad_origin` to a Host that isn't localhost, an IP address or a `PUBLIC_URL` name, and to cross-site browser requests (AGEN-92)
- Auth enabled — API key for hooks, forwardauth SSO for dashboard (k8s deployment).
  Works with any forwardauth-capable IdP (Authentik by default, or Authelia,
  oauth2-proxy, Pomerium, Cloudflare Access via env config).
  `FORWARDAUTH_TRUST_SECRET` required for SSO production deployments (legacy
  alias `AGENTPULSE_AUTHENTIK_TRUST_SECRET` accepted until v0.8.0); see
  `deploy/k8s/FORWARDAUTH.md`.
  - API keys carry explicit scopes: `ingest` (hooks), `observe` (read-only,
    provably secret-free at the REST boundary), `respond` (the mobile
    companion: those reads, marking sessions seen, and a filtered live feed; never
    operator control), `manage` (full operator control). See `src/server/auth/route-scope-policy.ts`.

### AI gate rejection codes

- **404 / `{ error: "ai_disabled" }`** — AI not compiled in or disabled in settings
- **409 / `{ error: "ai_paused" }`** — Kill switch active; watchers paused

Do NOT use `503 / ai_kill_switch_active` — that code was never shipped.

## Key Conventions

- Biome for formatting (tabs, double quotes, semicolons)
- Dark theme is default
- Hook ingestion always returns 200 (rate-limited/oversize drops are silent; counters in /health)
- Agent text is masked before it is stored (`services/ingest-redaction.ts`, rules in `services/ai/redactor.ts`): every path that writes `events` rows or a session's text fields goes through it, and `ingest-redaction.guard.test.ts` pins the writers. A new writer must redact or be named there
- Hook deliveries are deduplicated by durable identity (`events.dedup_key`), not content comparison — repeated identical tool calls are all stored
- Continued Claude session (fork) row payloads are rebuilt from a per-kind whitelist on the server (`services/fork-call-row.ts`); a call row carries `{ tool, toolOutcome, is_error, exit_code, tool_use_id }` and never the command, path, URL or output. What a call ran is in `fork_tool_calls`, owner-only (`services/fork-tool-detail.ts`). The options "Include my fork MCP servers" (`~/.agentpulse/claude-fork-mcp.json` on the host) and "Allow subagents" are chosen per continued session, off by default
- Two layouts, **Classic** and **Current** (AGEN-188), present the same pages over shared state, data and actions. Current is the default; a stored per-viewer choice (`agentpulse.uiVariant.<viewer>`) wins; Settings → Appearance and the mobile drawer switch it. The layout is read only in the files listed in `src/web/lib/ui-variant-guard.test.ts`; `check:variant-import-graph` keeps `current/` and `classic/` modules apart, `check:web-bundle-budget` also gates gzip transfer per layout, and golden markup holds Classic unchanged except `ALLOWED_CLASSIC_DELTAS`. `components/Tabs.tsx` is the only `role="tablist"` (`tabs-guard.test.ts`); `lib/ai-gate.ts` is the AI-off state of Ask, Inbox, Digest and Analysis; `PageShell` and `lib/page-registry.ts` own page headings and widths; `/sessions` redirects to `/`. Current adds a session list beside session pages (by status, or a project tree chosen in Settings → Appearance) and the dashboard's `?project=<id>` filter narrows its lists only
- The Current dashboard has a **Recent** tab (finished sessions last active in the last 24 hours, 7 days or 30 days: `GET /api/v1/sessions?tab=recent&window=`, counted as `recentCounts` in `GET /sessions/stats`), and Recent and Completed group by Day by default (`src/web/lib/day-groups.ts`). Compare `last_activity_at` only through `lastActivityAtOrAfter`/`lastActivityBefore` (`session-tracker.ts`): the column holds two timestamp shapes
- `POST /api/v1/ui-layout` (a signed-in person or a `manage` key; 10 a minute per caller) records which layout each person or key last used (tables `ui_layout_reports`, `ui_layout_counters`, migration `0029`; 10,000-row cap, pruned after 30 days). The telemetry ping carries only counts (`ui_layouts`). `DO_NOT_TRACK=1`, `AGENTPULSE_TELEMETRY=off` or `AGENTPULSE_TELEMETRY_UI_LAYOUTS=off` means not collected: nothing stored, both tables emptied
- An unrecognized `agent_type`/`agentType` filter on `/sessions`, `/templates`, `/search` returns `400 { error: "invalid_agent_type", value, allowed }` instead of silently matching zero rows
- SQLite datetime: `"YYYY-MM-DD HH:MM:SS"` (no T/Z) — use `parseDate()` from `src/web/lib/utils.ts`
- Session names: adjective-noun pairs from `name-generator.ts`
- DB migrations: Drizzle (baselines in `drizzle/sqlite/` and `drizzle/postgres/`); existing SQLite installs use the legacy `initializeDatabase()` path unless `AGENTPULSE_LEGACY_INIT=false`
- `isWorking` toggles on UserPromptSubmit/PreToolUse (true) and Stop (false)
- Timeline events are filtered **client-side** in session detail UI (not server-side)
- A local install (install-local.sh, release track) updates with `~/.agentpulse/bin/agentpulse update [--to vX.Y.Z] [--allow-downgrade] [--wait]`, `update rollback` and `update status`: it stages the release beside the running copy, smoke-boots it on a copy of the database, waits for the supervisor to be idle, swaps, health-checks and rolls back on failure (`src/updater/`; the server, web and MCP can't start it). `AGENTPULSE_UPDATE_CHECK=off` also stops the updater (outcome `update_check_off`). Releases are described by a signed Ed25519 manifest (`releases/release-data.json`, `docs/RELEASING.md`); the update notice on every client reads it through `/health` and `/capabilities` `update`. A Postgres install is never updated across a migration; `--supervisor-only --server-url <url>` installs a supervisor for a remote server.
- Token usage and estimated cost (AGEN-164): `POST /api/v1/hooks/usage` (hook-ingest key; never creates or reopens a session; always `200 {ok, recorded, retry}`) and `POST /api/v1/supervisors/:id/managed-sessions/:sessionId/usage` (supervisor credential) feed `session_usage`, written only by `services/session-usage.ts`; `GET /api/v1/sessions/usage` (aggregate, observe-readable), `GET`/`DELETE /api/v1/sessions/:id/usage` (the delete is an admin's) and a `usage` field on session rows and the detail read it. Cost is an estimate from list prices, never a bill. Managed Codex's own process reports no usage yet (deferred); the Codex observer, the relay and managed Claude do. Heartbeats may carry `codexRateLimits`.
- Supervisor writes are ownership-checked (`session-ownership.ts`) — a supervisor acting on a session it doesn't own gets `403 { error: "session_not_owned" }`
- Four observed agent types: `claude_code`, `codex_cli`, `copilot_cli`, `opencode`. `LAUNCHABLE_AGENT_TYPES` (`src/shared/constants.ts`) is `["claude_code", "codex_cli"]` — Copilot CLI and OpenCode are observe-only, use `isLaunchable()` (or `isObservedOnly()`) to check. OpenCode reports through two plugins (`scripts/opencode-plugin/`: 1.x as `plugins/agentpulse-opencode-1.js`, 2.x as the folder `plugins/agentpulse-opencode-2/`) that forward OpenCode's own event names in an envelope the server maps; `AGENTPULSE_SKIP` isn't seen by a running 2.x service. Hook-event lists (Claude/Codex/Copilot/OpenCode 1.x/OpenCode 2.x: 16/12/10/8/10 events) must stay in parity across setup scripts and `SetupPage.tsx`; `bun run check:hook-event-parity` and `check:agent-type-parity` (both chained into `check:architecture`) enforce it.

## Core API Endpoints

**Public:**
- `GET /api/v1/health` — Health check (503 until DB ready)
- `GET /api/v1/ready` — Readiness probe (503 during graceful drain)
- `POST /api/v1/csp-report` — Browser CSP violation report receiver (unauthenticated)
- `GET /setup.sh` — Self-contained hook setup script

**Hook ingestion:**
- `POST /api/v1/hooks` — Receive hook events (always 200)
- `POST /api/v1/hooks/status` — Receive semantic status updates

**Internal (loopback-only; refuses any request carrying `Origin`, `Sec-Fetch-*` or a non-JSON `Content-Type`, 403 `bad_origin`):**
- `POST /api/v1/internal/drain` — Initiate graceful drain (blocked externally by Traefik)

**Sessions:**
- `GET /api/v1/sessions` — List sessions
- `GET /api/v1/sessions/stats` — Dashboard KPI stats
- `GET /api/v1/sessions/:id` — Session detail with timeline
- `GET /api/v1/sessions/:id/file-changes?beforeId=` — What each prompt changed, a page at a time; edits from the agent's edit tools only (not shell commands, git or by hand; not continued Claude or managed Codex sessions)
- `GET /api/v1/sessions/:id/file-changes/detail?ids=` — The content of up to 20 of those edits
- `PUT /api/v1/sessions/:id/notes` — Save notes
- `PUT /api/v1/sessions/:id/rename` — Rename
- `PUT /api/v1/sessions/:id/native-name` — Pull-only sync of Claude Code's native session name (statusline)
- `PUT /api/v1/sessions/:id/pin` — Toggle pin
- `PUT /api/v1/sessions/:id/archive` — Archive
- `DELETE /api/v1/sessions/:id` — Delete session + events
- `GET /api/v1/sessions/:id/claude-md` — Get CLAUDE.md content
- `PUT /api/v1/sessions/:id/claude-md` — Save CLAUDE.md content

**Managed approvals (Codex, and Claude Code forks):**
- `GET /api/v1/sessions/:id/approvals` — Open (and recently closed) command, file-change and (Claude) tool approvals for a managed Codex session or a continued Claude Code session, with the host's state (`manage` key or a signed-in person; owner or admin in team mode)
- `GET /api/v1/sessions/:id/approvals/:approvalId` — One approval with the full text a person is shown and its hash
- `POST /api/v1/sessions/:id/approvals/:approvalId/decision` — `{ decision: "accept" | "decline" | "cancel", presentationHash? }`; accept needs a signed-in person and the hash, never an API key
- `POST /api/v1/supervisors/:id/managed-sessions/:sessionId/approvals` and `POST /api/v1/supervisors/:id/approvals/sync` — supervisor credential only: report a request, and poll for answers

**Taking over and resuming Codex sessions, and continuing Claude Code sessions (forks):**
- `POST /api/v1/sessions/:id/bind` — `{ targetSupervisorId, sameMachineConfirmed: true }`; takes an observed Codex session over on that host, or forks an observed Claude Code session there (the original is never written; the fork is a new session, `<name> (continued)`). A signed-in person only, never an API key (`human_required`). Refusal codes are in `src/shared/session-resume.ts`
- `POST /api/v1/sessions/:id/resume` — no body; resumes a managed Codex session or a Claude fork whose process is gone (`degraded`), under the mode the fork started with
- `POST /api/v1/sessions/:id/interrupt` — Stop turn: ends a continued Claude session's running turn and keeps the session open (`manage` key or a signed-in person, never a `respond` key; owner or admin in team mode; 6 a minute per caller). MCP: `stop_session_turn`
- `GET /api/v1/sessions/:id/tool-calls` and `GET /api/v1/sessions/:id/tool-calls/:toolUseId` — what a continued Claude session's tool calls ran, kept 7 days and encrypted with `AGENTPULSE_SECRETS_KEY`: a signed-in person only (the session's owner or an admin in team mode), every API key refused `human_required`; `view=index` omits the `input` and `output` keys (absent, not null); with `DISABLE_AUTH=true` the Host must be loopback, an IP address or allowlisted (`bad_origin`); each read is audit-logged (actor, session, count; no content). No MCP tool
- `POST /api/v1/supervisors/:id/managed-sessions/:sessionId/tool-calls` — supervisor credential only: report what a fork's calls ran

**Usage:**
- `GET /api/v1/sessions/usage` — Usage and estimated cost by model for the caller's scope (`owner`, `host`, `days` 1 to 90)
- `GET /api/v1/sessions/:id/usage` and `DELETE /api/v1/sessions/:id/usage` — one session's per-model rows; the delete clears them (admin only)
- `POST /api/v1/hooks/usage` — token counts from the Codex observer or the relay (ingest key)

**Daily work log (a signed-in person only, never an API key; needs the Labs flag `analysisReports`):**
- `GET /api/v1/ai/worklog/days` and `GET /api/v1/ai/worklog/days/:date` — the days with a log, and one day's version in use (a team admin may add `?subject=user:<id>`, audited)
- `GET /api/v1/ai/worklog/days/:date/versions/:runId` (`?edit=<id>`) — one generated log or saved edit
- `POST /api/v1/ai/worklog/days/:date/edits` — `{ runId, baseToken, text }`; saves a version and puts it in use
- `PUT /api/v1/ai/worklog/days/:date/standing` — `{ runId, editId, baseToken }`; chooses the version in use (`editId: null` is the generated log); all three writes answer the day plus `writtenToken`, the token that write left
- `DELETE /api/v1/ai/worklog/days/:date/edits/:editId?baseToken=<token>|none` — removes one saved edit; only the person whose log it is may write
- `GET`/`PUT /api/v1/ai/worklog/settings` and `POST /api/v1/ai/worklog/days/:date/generate`

**Projects:**
- `GET /api/v1/projects` — List projects, full detail (`manage`-scoped only)
- `GET /api/v1/projects/summary` — Observe-safe project list (id/name/defaults, redacted `githubRepoUrl`)

**Settings:**
- `GET /api/v1/settings` — Get all settings
- `PUT /api/v1/settings` — Update setting (403 for protected keys: `{ error: "key_not_user_settable", key }`)

**Other:**
- `GET /api/v1/search?kinds=session&q=` — Full-text search (FTS5 on SQLite, ILIKE on Postgres)
- `GET/POST/DELETE /api/v1/api-keys` — Manage API keys (scopes: `ingest`, `observe`, `respond`, `manage`)
- `WS /api/v1/ws` — Real-time event stream

**MCP:** `agentpulse mcp serve` exposes this API over the Model Context Protocol for external agents (Claude Code, Codex CLI). `list_sessions` accepts `agent_type: "copilot_cli"` or `"opencode"` for filtering; orchestration tools (launch/template) accept only `claude_code`/`codex_cli`. See `docs/MCP.md` for the full tool catalog and scope model.

## Feature parity across clients

Every new feature must address parity across all clients: the web dashboard (`src/web/`), the MCP server (`packages/agentpulse-mcp/`), the iOS companion app (a separate, closed-source repository that consumes the REST/WebSocket/push contract), and Telegram/Ask where relevant. Each plan has a `Client parity` section. For each client it says one of: implemented (with the phase), follow-up (with the ticket), or not applicable (with the reason). A contract change counts as a parity change even when nothing new is visible, because the iOS app decodes those shapes. See CLAUDE.md, *Feature parity across clients*.

## OSS Hygiene

- Never commit real domains, IPs, API keys, hostnames, or private infrastructure identifiers
- Replace private values with safe placeholders before commit
- `deploy/k8s-homelab/` (gitignored overlay) is the correct place for real deployment values
