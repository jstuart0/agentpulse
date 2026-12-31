# Changelog

All notable changes to AgentPulse are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and — while the
project is still pre-1.0 — breaking changes land under the regular `Changed`
section with a `⚠ breaking` prefix so they're easy to spot.

## [Unreleased]

## [0.16.0] — 2026-12-31

### Upgrade notes

- **Only the server needs upgrading.** The hook relay, supervisors and the installers are unchanged from 0.15.0. No migration. (The relay in the next note is the mobile push relay, a separate service, and matters only if push is set up.)
- **Deploy order for session attention (S12): the relay first, then this server.** A relay that doesn't know the Live Activity `attention` key refuses it. The server then sends that device's states without the key and retries once without it, so the gap is 15-30 s plus any rate-limit hold. No migration. Known residual: a fresh Drizzle SQLite install has no index on `ai_hitl_requests(session_id)` (only legacy-init installs have one, and `main` has the same gap); the watcher lookup still avoids a full table scan, and the index is a follow-up.
- **Recent tab:** an older server answers `tab=recent` with `400 invalid_tab` and sends no `recentCounts`, so a dashboard or MCP client talking to one falls back to the Completed tab rather than showing a wrong list.

### Added

- **A Recent tab** on the dashboard (Current layout): finished sessions last active in the last 24 hours, 7 days or 30 days, chosen with a control under the tabs (24 hours by default, remembered per person). Its badge is the server's count for the chosen window. An empty window offers the next wider one and the Completed tab; a complete list says how many older finished sessions Completed holds.
- **Day sections for finished work.** Recent and Completed group by Day by default: Today, Yesterday, a weekday with its date for the rest of the week, then a section per month. Cards stay in time order and show the time they were last active and how long they ran ("3:42 PM · ran 42m"); a section's count appears once all of it is loaded. Group by still offers Project, Agent and the others, and finished tabs remember their own choice apart from the Active tab's. Classic is unchanged.
- **`GET /sessions?tab=recent&window=24h|7d|30d`** (window defaults to 24h; an unknown one is 400 `invalid_window`, and `window` without `tab=recent` is 400 `unsupported_combination`) and **`recentCounts`** in `GET /sessions/stats`. MCP `list_sessions` takes `tab` and `window`; `get_stats` returns `recentCounts`. iOS: AGEN-196.

#### Session attention (S12)

- **Why a session waits.** Session rows, cards, `GET /sessions/:id` and the `session_created` / `session_updated` frames carry `waitKind` (`permission`, `agent` or `turn`, an open-valued string; only while the session is waiting) and `watcherOpen` (an open, unexpired watcher request). `watcherOpen` goes only to a caller who can read the session and is worked out on every read and frame, never stored; absent means unknown.
- **`GET /sessions?attention=blocked`** lists the Blocked set (an open permission wait or an open watcher request), with `total` and `truncated`. Any other value 400s `invalid_attention`; combined with `operational`, `status` or `fields` it 400s `unsupported_combination`.
- **`stats.attention`** in `GET /sessions/stats` is `{blocked, yourTurn, unknown, truncated}`. `unknown` counts waiting sessions whose watcher state was withheld from this caller.
- **Live Activity pushes** gain an optional `attention` (`blocked` or `yourTurn`) on a waiting state. Updates are latest-wins and one is in flight per device and activity.
- New capability `sessionAttention`.
- **WebSocket.** `watcherOpen` is stamped on each frame and removed per recipient who can't read the session. When frames for a session queue up, one lookup covers the batch and every frame is still sent, in order. Authority refreshes take a per-socket ticket and fail closed, with a 5 s deadline. A socket whose key changes owner closes with 4003, now for unrestricted sockets as well as restricted ones.

### Fixed

- **Time-window filters on last activity now hold on the boundary day.** `last_activity_at` is stored both as ISO text and in the column default's `YYYY-MM-DD HH:MM:SS` form, and a plain text comparison put the second before any same-day bound, so Ask's "today" and "in the last N hours" could leave out a session last active that morning. The filters compare a normalised form now.

## [0.15.0] — 2026-12-30

### Upgrade notes

- **Only the server needs upgrading.** Relays, supervisors and the installers are unchanged from 0.14.0. Two migrations, both dialects, applied in order at boot (`0028`, then `0029`).
- **Push notifications (single replica).** The settled "Your turn" push keeps its candidates in memory, so a restart drops the ones armed in the last window. An app that hasn't been updated still gets the "Your turn" push (now at normal level, once the agent has settled) and nothing new. New environment variables `AGENTPULSE_PUSH_TURN_SETTLE_MS` (default 30000) and `AGENTPULSE_PUSH_TURN_PENDING_SETTLE_MS` (default 600000).
- Migration `0028_analysis_worklog_edits`, both dialects, applied at boot: new tables `analysis_worklog_edits` and `analysis_worklog_standing`, and the column `ai_analysis_runs.last_edit_version`.
  Rolling back below it requires deleting the rows of both new tables first, which destroys every saved edit. See [Upgrading to migration 0028](deploy/k8s/README.md#upgrading-to-migration-0028-sqlite-and-postgres-work-log-editing).
- Migration `0029_ui_layout_reports`, both dialects, applied at boot: new tables `ui_layout_reports` and `ui_layout_counters` (which layout, and for Current which session list, each person or key last used; capped at 10,000 rows and pruned after 30 days, even with event retention off). Rolling back below it leaves the tables in place. See [Upgrading to migration 0029](deploy/k8s/README.md#upgrading-to-migration-0029-sqlite-and-postgres-layout-reports).
  A development database that ran an early build of 0029 (before `session_list` was added) needs its two tables dropped before the next start.
- **The Current layout is now the default**, for everyone who hasn't chosen one. Anyone can go back in Settings → Appearance (or the mobile drawer), and Classic stays available. A stored choice always wins.
- **Layout telemetry.** The browser reports which layout it uses to `POST /api/v1/ui-layout` (manage-scoped, 10 a minute per caller), and the telemetry ping gains an optional counts-only `ui_layouts` field (never an identity; sent by default). `DO_NOT_TRACK=1`, `AGENTPULSE_TELEMETRY=off` or `AGENTPULSE_TELEMETRY_UI_LAYOUTS=off` (environment, applied on restart) means not collected: the route stores nothing, both tables are emptied, and the field is removed from the saved last payload. With auth off the whole instance counts as one identity. `/health`'s `retention.lastRun` gains `uiLayoutReportsDeleted`.

### Added

- **Every-turn push is its own opt-in.** A new category `TURN_ENDED` (event `turn_ended`, off by default, at most 5 an hour per session) is sent at once on every finished turn of a hook-reporting agent or a managed session, to devices that turn it on. New capability `settledTurnPush`. No payload member was added.
- **Two layouts, Classic and Current.** Current is the default; switch in Settings → Appearance or the bottom of the mobile drawer, keeping your page, drafts and filters (with Undo). People who used AgentPulse before this release see a one-time banner offering Classic. Your choice is stored per person on the browser.
- **A session list beside session pages (Current).** Sessions grouped as Needs you, Working, and Idle, with search, a `[` shortcut to fold it, and a sheet, overlay or inline panel by screen size. Settings → Appearance can show it as a **project tree** instead. It replaces Live Sessions on the dashboard, and the open-session strip becomes an optional pinned row.
- **The dashboard filters by project** (`/?project=<id>`, with a Clear chip); the status cards and counts still cover every project and say so.
- **The layout counts include which session list each Current identity uses** (by status or project tree). The browser reports it with its layout report, the ping carries it as `list_status` and `list_tree`, and Settings → Telemetry shows the counts to admins. Counts only; the same opt-outs apply.
- **A Changes tab on each session** shows the file edits made after each prompt: files, line counts and a line diff, newest prompt first. Counts too different to compare line by line read "about", a change to the final line break alone is said, and a notebook edit says whether the cell was added, replaced or deleted. It is read from events already stored, so it covers past sessions and needs no migration. New endpoints `GET /sessions/:id/file-changes` and `/file-changes/detail`, readable by whoever can read the timeline; new capability `fileChanges`.
- Only edits the agent's hooks reported from its edit tools are shown. Changes from shell commands (a patch run through a shell tool included), formatters, git or by hand aren't recorded. Continued Claude sessions and managed Codex sessions keep no diffs, and the Codex observer reports no edits (AGEN-186). An edit after a prompt with no text that was never sent (always so in OpenCode) is listed under the prompt before it. A failed Copilot edit, or an aborted OpenCode call that ended without an error, may be listed as made.
- **Edit the daily work log (same Labs flag, `analysisReports`).** Edit your own day's log as plain text, keep earlier versions, choose which one is in use, and delete any edit you saved. The last 20 edits of each generated log are kept, up to 64,000 characters each. An edit is removed with the log it came from. **What you type is stored as typed: passwords and keys are not masked**, and in team mode an admin can read saved versions (logged). API keys and MCP can't read or write them. Capability `analysisWorklogEdit`. (AGEN-166) An open day is read again when you return to the page and every 30 seconds while it's visible, so a log removed elsewhere leaves the screen.

### Changed

- **⚠ "Your turn" is sent once, after the agent has settled, at normal level.** `turn_completed` / `NEEDS_YOU_TURN` used to fire on every Stop at time-sensitive level. It now waits about 30 seconds after the agent stops, or up to 10 minutes while its subagents or scheduled work are reported in flight, and is skipped when you've answered, started a new turn, or the session is waiting on a permission or a watcher request. Best effort: an agent that reports no pending work (Codex, OpenCode, managed sessions, an older Claude Code) can get it early. A device that gets the every-turn push for a turn doesn't also get "Your turn" for it. A session ending sends it at once.
- **The dashboard follows the same rule in a hidden tab.** It says "<name>: your turn" once the turn settles, and "<name> needs your approval" or "<name> needs your reply" when a permission wait or a watcher request opens. The needs-approval and needs-reply alerts are on by default. Two browser-local opt-ins, both off by default and kept in this browser only, change the rest: "Notify on every turn" swaps the settled notice for a "stopped" one on each turn, and "Notify when a session starts" turns on the "New session" notification. In team mode a tab alerts only for the viewer's own sessions.
- **New WebSocket frame `turn_settled`, body `{ sessionId }` and nothing else.** The server sends it when a turn settles (the same moment as the "Your turn" push, whether or not push is set up). It goes only to web readers who can read the session: in solo mode every web socket, in team mode only a reader of that session, and never to a mobile socket. The dashboard uses it to show the hidden-tab "your turn" notice.
- **One tab bar on a session page** (Current), with an Activity toolbar for the Prompts, Conversation and Progress views, a Filters popover, and rare header actions in an overflow menu. Both layouts share one accessible tab control, now also used for the dashboard's Active, Completed and Archived tabs.
- **A failure summary under the session header** lists failed prompts, tool calls and launches and jumps to each; failures show in every view, and a failed Bash call names the command.
- **A shorter dashboard (Current):** the status cards are the only summary and apply on Active; other stats sit behind "Show usage"; cards drop the field they are grouped by; one "Mark all as seen" replaces the per-card button on waiting sessions (errors keep "Dismiss error"). A count mismatch ("All 8" against "Total 9") is fixed in both layouts.
- **Grouped navigation** (Work, Library, Setup) in the sidebar and drawer, and a section index on Settings. The nav is links; `/sessions` now redirects to the dashboard.
- **Pages say why AI features are empty** when AI isn't set up, is switched off or is paused (and say who can turn it on), and hide the Ask composer and Analysis form until AI can run.
- **Plainer words and empty states:** one state word per session, dated and pluralised text, a labelled card menu, page headings that don't repeat the nav label, and empty states instead of rows of zeros on Hosts, Templates and Projects.
- Edit blocks in the timeline now use a real line diff: changing one line of a block counts as one added and one removed.
- On a day's work log, **Copy** now gives plain text (links and `@` signs broken up, no list of sessions that weren't read) instead of escaped markdown. **Download** of a generated log is unchanged.
- The work log's list of days now shows a day you can't fully read as removed, as opening it already did.

### Fixed

- A successful telemetry ping no longer fails afterwards writing a null `telemetry:last_error` (the value column is NOT NULL), which made `sendTelemetryNow` report an error for a ping that had been sent.
- A work-log date that doesn't exist, such as month 13, now answers `400 invalid_date` instead of a server error.

## [0.14.0] — 2026-12-29

### Upgrade notes

- **Upgrade the server first, then relays and supervisors.** Five migrations, both dialects, applied in order at boot:
  - `0023_auth_session_cookie_secure` adds `auth_sessions.cookie_secure`.
  - `0024_transcript_cursors` adds `transcript_cursors`.
  - `0025_session_usage` adds `session_usage`, `session_usage_runs`, `supervisors.codex_rate_limits` and one index on `managed_sessions`.
  - `0026_analysis_reports` adds `analysis_consents`, `ai_analysis_runs`, `ai_analysis_run_sessions`, `ai_analysis_quota` and a trigger on `sessions` that drops a session's analysis consent when its owner changes.
  - `0027_analysis_worklog` adds six columns on `ai_analysis_runs`, five indexes and the tables `analysis_worklog_settings` and `analysis_worklog_zones`.
- Re-run the relay installer (`/setup-relay.sh`) after the server is upgraded to get usage reporting for observed Claude Code sessions. The relay starts counting a session from the point it first reads its transcript, so turns from before the update aren't counted. Restart supervisors to get usage from managed Claude sessions. Managed Codex sessions don't report usage from their own process yet (AGEN-182).
- **Transcript sync now runs only in solo mode by default** (`AGENTPULSE_TRANSCRIPT_SYNC=auto`). In team mode the server no longer reads transcript files unless you set `on`. Set `off` to stop reading them anywhere.
- **Every browser session that existed before this release is signed out once**, the first time it is used on the upgraded server. AgentPulse can't tell which old sessions were issued with the Secure attribute, so it retires all of them. ForwardAuth users are signed in again automatically; **every local (cookie) session is signed out once and must sign in again, and any pairing code minted from such a session stops working** (mint a new one). From then on, a server sending Secure cookies refuses any session that wasn't issued Secure, including one issued while `AGENTPULSE_INSECURE_COOKIES` was on, or by an older pod during a rolling update (you may be asked to sign in more than once until the rollout finishes). Open dashboard tabs keep their live connection until the server restarts, which an upgrade does.
- If you ran a server built with plain `bun run build` (or installed with `install-local.ps1`), it printed the default API key, which has `ingest` and `manage`, to its log. Revoke that key in Settings → API keys and mint a new one.
- A production server reached over plain http (`install-local.sh` with auth on, Docker or Kubernetes without TLS) sends a Secure cookie the browser drops, so local sign-in can't hold a session. Serve it over HTTPS. For a solo server on a trusted LAN only, `AGENTPULSE_INSECURE_COOKIES=true` turns Secure off. Team mode over plain http isn't supported: it refuses to start with that flag.
- Safari doesn't keep a Secure cookie on `http://localhost` (Chrome and Firefox do).
- Over plain http with `AGENTPULSE_INSECURE_COOKIES` off, a browser that still holds a pre-upgrade cookie sends it on every request. Behind ForwardAuth each such request mints a new session row that the browser drops: one database write per request until you serve over HTTPS or set the flag (solo only).
- `POST /api/v1/launches` and `POST /api/v1/templates/preview` now require a JSON body: a script that posts without `Content-Type: application/json` gets `415`. The dashboard and the MCP package already send JSON.
- `AGENTPULSE_CODEX_OBSERVER` set to a value AgentPulse doesn't recognise now turns the observer **off** (before, only `off` did). Check the value if Codex sessions stop appearing.
- Analysis reports and the daily work log are behind the Labs flag `analysisReports`, off by default.

### Security

- **The server no longer reads whatever file a session's `transcript_path` names.** The path is judged first: absolute, under the agent's own transcript directory, named for the session, a regular file you own, opened without following a link, and checked again after the open. A hostile hook can no longer point the sync at another file on the server.
- **Transcript sync honours this machine's exclude rules**, read-only. It stays off by itself (`rules_unverifiable`) when the server runs in a container that can't see the exclude file; `AGENTPULSE_TRANSCRIPT_SYNC=on` overrides that.
- Reads are bounded (1 MiB a pass), the position is kept per file identity in `transcript_cursors`, and `GET /instance` reports the sync's state (the server's home path only to an admin).

### Added

- **Token usage and estimated cost (AGEN-164).** The relay reports usage for observed Claude Code sessions from their transcripts. Managed Claude sessions (launched, prompted and continued) report their usage too, with a separate on-disk lane that keeps headless reports while the server is unreachable. Sessions show the tokens they used and an estimated cost
  from published list prices (an estimate, never a bill; models with no published price count tokens only). The
  Codex observer reports usage from the rollout files it already reads (`POST /api/v1/hooks/usage`, a separate route
  that never creates or reopens a session). The session card, the session page (per-model table, admin "Reset
  usage") and the dashboard (usage by model, collapsed) show it, and the MCP tool `get_usage_summary` reads it.
  New endpoints: `GET /sessions/usage`, `GET`/`DELETE /sessions/:id/usage`; new capability `sessionUsage`.
  Managed Codex sessions don't report usage from their own process yet (deferred): the Codex observer's report is
  the only Codex source. A second report for one model with two run keys is folded before pricing, additive
  totals are capped in SQL, and the dashboard's cached totals are dropped the moment a session changes owner,
  is claimed, reset or deleted.
- **Structural Codex observer** (`AGENTPULSE_CODEX_OBSERVER=structural`, idea from the khdvkv fork): only threads listed in `~/.agentpulse/codex-observer-enroll` are reported, and only their ids, event names, a fixed set of tool and model names (anything else is `other`) and turn ids. No text, directories or transcript paths leave the machine. Exclusion rules still win over enrollment. Codex's own native hooks are a separate channel and are not limited by it.
- Hosts advertise `codex_observer_full|structural|off` (and `codex_native_hooks_seen`); the Hosts page shows what the observer reports, as of the supervisor's start.
- **`AGENTPULSE_INSECURE_COOKIES=true`** sends the sign-in cookie without Secure on a solo production server reached over plain HTTP. Boot and the team-mode switch refuse it; Settings shows a notice while it's on. A development server listening beyond loopback with auth on now warns that its cookies aren't Secure, and a server in team mode whose cookies aren't Secure warns at boot that sessions are sent over plain HTTP. Thanks to Narwalrus (fork).
- **New session dialog.** Start a Claude Code or Codex session from the dashboard, or from the first-run screen once a host is connected. Pick the agent, the host, the directory and an optional first prompt; the name, launch mode and privileges are under Advanced. It uses the Templates page's server preview. Approvals are on by default (headless Claude is a restricted run, where anything your Claude or project settings don't allow is refused; Codex asks before commands and keeps edits inside the directory), and what will run is shown before you press Start. Pressing Start twice, or again after a lost answer, starts one session. Idea from the ChenLiangzai97 fork. (AGEN-162)
- **Daily work log, after an idea by ChenLiangzai97 (same Labs flag, `analysisReports`).** Turn on **Keep a daily work log** on the Analysis page (Work log tab) and AgentPulse writes one short log of each day the next morning, from the sessions you've included in analysis reports that had activity that day. Your day runs in the time zone you pick; a log is scheduled between 00:30 and 01:30 local and retried twice after a failure. You can ask for yesterday by hand, up to 5 times. It reads at most 8 sessions a day and lists the others as not read. Logs are shown as plain text with Copy and Download, are read only by you (an admin's read is logged), and are removed with the same consent and 90-day rules as reports. The log counts against your 20 runs a day and the shared AI spending cap. MCP: `list_analysis_runs` takes `kind: "worklog"` (metadata only). Migration `0027_analysis_worklog`: `ai_analysis_runs` gains `kind`, `worklog_date`, `worklog_timezone`, `no_sessions`, `schedule_key` (unique) and `priority`; new tables `analysis_worklog_settings` and `analysis_worklog_zones`. Edits to a log are not part of this release.
- **Analysis reports (Labs `analysisReports`, default off).** Pick up to 8 consented sessions and a time range of at most 31 days, and AgentPulse writes one report of what was done, what was checked, what is unfinished and which decisions were made, with each statement checked against the recorded events. Each session needs consent from its owner (an admin for an unowned session) given by a signed-in person; any owner change drops it. A report is readable by the signed-in person who asked for it and, in team mode, by an admin; API keys and MCP get metadata only (`list_analysis_runs`, `get_analysis_run`). Reports are removed when consent is withdrawn or a session is deleted, and after 90 days (or the event-retention window when that is shorter). Based on work by ChenLiangzai97 in their fork.

### Changed

- `AGENTPULSE_CODEX_OBSERVER` now accepts `full`, `structural` and `off` (and `on`/`true`/`1`/`yes`, `false`/`0`), trimmed and case-insensitively. **An unrecognised value now turns the observer off** (before, only the exact `off` did); the supervisor logs the value once.
- `CODEX_HOME` is used only when it is an absolute path, in every installer, `agentpulse setup`, the relay and the supervisor. A relative or drive-relative value is ignored with a warning and `~/.codex` is used. The relay's protected-directory check follows it.
- On Windows `CODEX_HOME` counts only as a drive path (`C:\`, `C:/`) or a UNC path; `\Codex` and `/Codex` are ignored, the same in the relay, the supervisor, `agentpulse setup` and the PowerShell installer.
- Transcript sync refuses a file with more than one hard link (`multiple_links`), judges a `cwd` however its key is spelled, commits the rows and the cursor together, and reads at most 4 MiB in a pass.
- Excluded transcript rows are judged again when the rules change (removing a rule re-enables sync), and rejected rows expire after 24 hours.
- `POST /api/v1/launches` and `POST /api/v1/templates/preview` refuse a foreign Origin (`403 bad_origin`) and a body not sent as `application/json` (`415 unsupported_media_type`); a browser request marked cross-site by `Sec-Fetch-Site` is refused too. They refuse a `launchSpec.prelaunchActions` that is present and not an empty list (`null` counts as absent). A Windows host's `C:\…` directory is now kept as written and judged by Windows path rules. A directory that isn't a full path on the target host is refused ("Use a full path"); on Windows that means a drive path (`C:\…`) or a `\\server\share` path. A host reporting `cygwin` or an unknown platform is refused for launches and takeovers. Taking over a Codex session on a Windows host now judges its directory by Windows rules.
- Global keyboard shortcuts (`/`, Cmd+K) no longer fire while a dialog is open, and Tab wraps correctly around radio groups inside dialogs.
- **The server reads a transcript only from the agent's own directory.** A session's `transcript_path` is text the sender chose, so the sync judges it first: absolute, no `.` or `..` segments, no UNC form, a regular file under the Claude or Codex transcript directory on this machine, named for the session, opened without following a link. Anything else is skipped and counted (Settings shows what the sync is doing).
- **Transcript sync honours this machine's `~/.agentpulse/exclude`.** A session whose working directory a rule covers is never read while the rule stands (removing the rule resumes it). An invalid rules file stops the sync and says so.
- The read position is kept in `transcript_cursors` (not in session metadata), reset when the file is replaced or shortened, and a pass reads at most 1 MiB or 500 lines. Sessions are served fairly: the 400 most recently active first, plus a sweep of the rest.
- **Review pass on the analysis reports and the work log.** A run asked for with an API key that has since been revoked stops; the last check before the model call is one guarded write that also needs consent still to be valid, and withdrawing consent stops a call already in flight. The daily 20-run limit counts days in the person's work-log zone (UTC for a key). Withdrawing consent releases every affected run's slot and quota in batches, however many there are. An env-locked `AGENTPULSE_MODE=team` boot voids consent given in solo mode. A manual day with no sessions counts toward its 5 attempts, and the consent route has its own rate limit. A run reads only the evidence inside its time window. Three indexes join migration 0027 (quota prune, spend-today and the retention scan), and the retention scan no longer reads every run on every pass. The scope plan test now checks covering plans on both databases, and the Postgres job runs it.
- **Analysis page.** Full tab pattern (arrow keys, labelled panels), loading and retry states, Start and Generate keep focus and announce progress, report and day headings with their range, the work log shows the same structured report as a report does, a failed attempt says why (above an older log too), yesterday can be generated by hand from the day after the log is turned on, even before the first scheduled run, the time zone field starts from your browser's zone and follows a pending change, and error text is readable in light mode. "Include in analysis reports" is a labelled switch in the session header (a menu item on a phone), explains what is sent and who can read it, and stays available to remove consent while the Labs flag is off.
- **Withdrawing consent, changing a session's owner or revoking a key now stops an analysis call already in flight on the same server.** The last consent check sits immediately before the request, and an answer that arrives after consent was lost is dropped, keeping only metadata. Remaining limit: when a revocation lands in the instant between that check and the request, or on another replica, excerpts from at most one call can reach your model provider; the answer is never stored or shown. Session summaries have the same limit.

### Fixed

- `bun run build` builds the server in production mode (`build:server` sets `NODE_ENV=production`). Before, `bun run build && bun run start` and Windows `install-local.ps1` installs served no web UI, printed the default API key, set cookies without Secure, accepted requests from the Vite dev port 5173, and reported their telemetry install class as `dev`. The Windows fix should apply but hasn't been run on Windows. CI now fails if the built server bundle isn't a production build. Thanks to ChenLiangzai97 (fork).

## [0.13.0] — 2026-12-19

### Upgrade notes

- Upgrade the server before supervisors, as always. No database migration.
- The container image now contains `src/supervisor`; images built from `main` after 0.12.0 exited at boot without it.

### Added

- **Discord channel (Labs `discordChannel`).** Send Notify reports and watcher proposals to Discord through a webhook
  owned by your own Discord application, with Approve and Decline buttons. A person enrolls the channel in Settings (an
  API key can't) with the webhook URL, the application's public key and **1 to 10 reviewer Discord user ids**, at most
  five channels per user. The channel stays unverified, sends nothing and takes no decision until Discord has pinged
  `/api/v1/channels/discord/interactions` with a request signed by that key. A click counts only when it is signed by
  that key, comes from the guild and channel the webhook posts to (read from Discord when the channel is enrolled) and
  its Discord user is on the reviewer list, judged on the channel as stored at that moment (not a per-process cache); Approve and Decline are both refused otherwise, and in team mode the channel's owner must have authority over the session for either. Changing a Discord channel's reviewers or detail level is a signed-in person's act, never an API key's. The reviewer's Discord
  user, guild, channel and interaction ids are recorded in the dispatch audit and the timeline. Discord sends are
  rate-limited on their own counts (30 an hour, like Telegram), model and session text is escaped so it can't form
  links or mentions, and the endpoint answers a request it can't verify with one 401, including when Discord is
  switched off in Labs or the application is unknown (a client over its per-address limit gets 429 and an oversize body
  gets 413, before any of that is judged). Additive for clients: a new channel kind `discord` and new report statuses `discord_sent`,
  `discord_skipped_rate_limit` and `discord_failed` in `telegramStatus`; no migration.
- **Mistral AI provider (#74, closes #1).** Choose Mistral in Settings → AI, enter a key and load its models. Reasoning
  models' chunked replies are read as text only, cached input is priced, and a Mistral key is masked by the redactor.
  The iOS app does not yet decode the `mistral` provider kind (follow-up).
- **`install-local.sh --trusted-root <dir>` and `--ca-cert <file>` (#72).** The
  installer asks which folders the supervisor may work in instead of defaulting to the home folder, which the
  supervisor refuses (`-TrustedRoot` on Windows). `--ca-cert` (macOS and Linux only) trusts a server's self-signed certificate for a `--supervisor-only` install: it accepts
  only a certificate that is self-signed (checked by its signature with `openssl`) and names the server, and refuses
  without `openssl`. `--yes` (`-Yes`) takes the defaults without asking.

### Changed

- **Anthropic models (#71).** `temperature` is sent only to models that accept it (current models refuse it), reasoning
  is reduced on the models that support it, prices are current for the 5.x models (Claude Haiku 5.5 was priced about 30x
  its list price), 1-hour cache writes are priced at 2x, and model ids are matched exactly.
- **The supervisor's own CA setting no longer reaches agents (#72).** Agents are started with an explicit environment
  that leaves out the `NODE_EXTRA_CA_CERTS` the supervisor uses to trust its own server.

### Fixed

- **The container image boots again (#70).** The runner stage copies `src/supervisor`, and a test fails if any runtime
  import of the server is missing from the image.
- **CI on main is green again (#75).** Three tests depended on state earlier test files left in the shared test database.

## [0.12.0] — 2026-12-19

### Upgrade notes

- **0.12.0 is the first release that can verify a signed release manifest (AGEN-155).** Installs on 0.11.0 or older never
  check for updates and need one manual update (`install-local.sh`, `docker pull`, or your usual tooling) to gain the notice
  and the updater. The minimum supported version in the manifest is 0.11.0, so older installs show a persistent banner once
  they are on a server new enough to read it.
- **`install-local.sh` and `install-local.ps1` now follow release tags, not the default branch.** An existing install moves to
  the newest release tag on its next installer run. `--ref <branch-or-tag>` (`-Ref` on Windows) keeps following that ref
  (`--ref main` for the development branch); such an install gets the update notice but is never updated by
  `agentpulse update`. Run `agentpulse update` instead of re-running the installer on a release-tracking install.
- **Container images are tagged by release.** `ghcr.io/jstuart0/agentpulse:X.Y.Z`, `X.Y`, `X` and `latest` (the last three
  only for the highest stable release), plus the existing `sha-` tags; the `agentpulse-backup` image carries the same tags.
  Both images carry a build-provenance attestation. A container never updates itself.
- Postgres installs are never updated across a migration by `agentpulse update`: back up and re-run `install-local.sh`.

### Added

- **Update notice on every client (AGEN-155).** The server reads a signed release manifest from the project's GitHub Pages
  site once a day (one plain HTTPS GET; no cookie, query, header or installation id). `GET /api/v1/health` carries `update`
  and `GET /api/v1/capabilities` carries the full status; `GET /api/v1/health?manifest=1` also returns the verified envelope.
  The dashboard shows an "Update available" badge to admins and a red banner for a security release, a withdrawn version or
  an unsupported one; **Settings > Updates** shows the running and latest versions, the update commands for the install kind
  and a **Check now** button (`POST /api/v1/update/check`, admin, once a minute). The MCP server gains the observe-scoped
  tool `get_update_status`. `AGENTPULSE_UPDATE_CHECK=off` turns the check off; `DO_NOT_TRACK` and `AGENTPULSE_TELEMETRY`
  don't. A server that can't verify the manifest shows a quiet "Can't verify updates" and never changes `/health`'s `status`.
- **Signed release pipeline.** `docs/RELEASING.md`; `release.yml` (on a `vX.Y.Z` tag) builds and attests both images and
  creates the GitHub release; `pages.yml` builds the manifest from git objects and signs it with an Ed25519 key held in a
  repository secret. `releases/release-data.json` pins which commit is each release. `.github/CODEOWNERS` covers the
  release files.
- **`agentpulse update` for local installs.** `~/.agentpulse/bin/agentpulse update [--to vX.Y.Z] [--allow-downgrade]
  [--wait]`, `update rollback` and `update status`. It stages the release beside the running copy, smoke-boots it on a copy
  of the database, waits for the supervisor to be idle, drains it, swaps, health-checks and rolls back on failure. A SQLite
  update that adds a migration snapshots the database first. A release with no `bun.lock` is refused. `install-local.sh
  --supervisor-only --server-url <url>` installs a supervisor for a remote server.
- **Opt-in scheduled auto-update, off by default.** `agentpulse update auto on [--allow-migrations] [--window HH:MM-HH:MM]`
  (terminal only, typed phrase, no server, web or MCP path can turn it on) installs a launchd or `systemd --user` timer that
  runs every six hours. Failures hold the next run back 1 h, 6 h, then 24 h; a version that failed after the install was
  touched is never retried.
- **Relay, statusline and exclude-check self-refresh, opt-in.** `bun ~/.agentpulse/relay.ts update auto on` lets the relay
  replace only `relay.ts`, the installed statusline and `exclude-check.sh`, after verifying the signed manifest and the files'
  digests, trying each in a throwaway home first. Agent config files are never touched. The installer now writes
  `~/.agentpulse/relay-launch.sh`.
- **Supervisor drain.** While an update runs, a new launch or prompt on that host is refused ("This host is updating
  AgentPulse") and Stop keeps working. New host features `local_updater` and `local_server`; the Hosts page shows a host
  update notice (not on the machine that runs the server itself).
- **Docker and Kubernetes update docs.** README "Docker image tags and updates" (pinned tags, Compose, Watchtower, Diun,
  Podman), `docker-compose.image.yml`, and notice-only guidance in `deploy/k8s/README.md`.
- New update outcome codes in `/capabilities` `update` (open-valued: clients treat an unknown one as unknown), including
  `update_check_off`. iOS follow-up: AGEN-156.

### Changed

- `AGENTPULSE_UPDATE_CHECK=off` also stops this machine's updater: when the server answers and reports its check as off,
  `agentpulse update` (by hand or scheduled) fetches nothing, updates nothing and ends with `update_check_off`.
- The supervisor reports its real version (it reported `0.1.0` before), and the relay and statusline carry versions that
  `scripts/release/version-parity.ts` keeps equal to `package.json`.

## [0.11.0] — 2026-11-10

### Upgrade notes

- **SQLite installs: this release records the migration ledger, and it is a required stop before the legacy init goes
  away (AGEN-67).** Boot once on this release with `AGENTPULSE_LEGACY_INIT` unset. The legacy init now writes
  `__drizzle_migrations` for every migration its schema really has, so `AGENTPULSE_LEGACY_INIT=false` works afterwards
  instead of failing with `duplicate column name` or `table ... already exists`. With the flag set to `false`, boot checks
  the ledger first and stops with a message (exit 1, nothing written) when it can't safely run `migrate()`. Back up the
  database file with its `-wal` and `-shm` files before switching. The procedure and recovery steps are in
  `deploy/k8s/README.md`, "Moving an existing SQLite install to Drizzle migrate". Postgres is unchanged.
- **Fork follow-ups: server first, then supervisors.** A host that doesn't advertise `claude_turn_interrupt` (Stop turn),
  `claude_fork_mcp` or `claude_fork_subagents` is refused (`409 host_upgrade_required`) or shown the option disabled with a
  reason, and a queued interrupt that reaches an old host fails at claim. `GET /capabilities` advertises `claudeStopTurn`,
  `claudeForkMcp`, `claudeForkSubagents` and (only with `AGENTPULSE_SECRETS_KEY` set) `forkToolDetail`. New wire values, all
  additive: control action type `interrupt`; approval closed reason and outcome `turn_stopped`; approval refusal
  `turn_interrupted`; `HeadlessPromptFailed` `status: "interrupted"` and `code: "interrupted_before_send"`; resume refusal
  `mcp_servers_changed`; decline-only reasons `custom_agent` and `nested_agent`; call-row keys `toolOutcome` and `tool`; outcome
  `stopped`. Migration `0022_fork_tool_calls` (both dialects) is a new table; see `deploy/k8s/README.md`. Set
  `AGENTPULSE_SECRETS_KEY` to turn tool detail on. Follow-ups for the iOS companion app: AGEN-131 to AGEN-134.

- **Fork follow-ups: review fixes (AGEN-119..123).** Team mode: MCP servers and subagents on a continued session belong to the
  machine's owner who agreed to them, so only that person can prompt the session, resume it, or accept its MCP and helper
  cards afterwards (`403 fork_options_host_not_yours`, also on the approval decision and on a HITL approve or Telegram
  prompt that reaches it); solo is unchanged. A host's report of the options it applied is held to what the takeover asked
  for. A Codex session asked for options answers `409 fork_options_not_supported`. A fork's timeline rows are whitelisted
  because the session is a fork (not because the sender says so), and a call row's text must be the fixed words. Stored tool
  detail: `view=index` now omits `input` and `output` (absent, not null; clients that read them from the index view get
  `undefined`), the Host is checked when authentication is off (`403 bad_origin`), each read is audit-logged, texts are
  bound to their session and call, an hourly cap per host is added, and Postgres serialises the per-session cap. The exclude
  judge expands `~` and `$HOME` and withholds Bash, helper and MCP output that names a rule path. A fork can't write the
  host's `~/.agentpulse` (decline-only `agentpulse_files`). Stop turn closes every open request of the session, whatever
  turn id the host gave it. The supervisor checks the MCP copy directory's owner and removes leftover copies at start. New
  wire values, all additive: refusal codes `fork_options_host_not_yours` (bind, resume, prompt, approval decision) and
  `fork_options_not_supported`; decline-only reason `agentpulse_files`; audit line `fork_tool_detail_read`. Stated
  residuals: a rule added after a call was kept does not remove it; a user agent file named `general-purpose`.

- **Take over and resume: server first, then supervisors.** A host that doesn't advertise `resumes_sessions` is refused
  (`409 host_upgrade_required`) and a queued action that reaches one fails at claim. Sessions launched before the upgrade that
  lost their process can be resumed only if the thread is one this supervisor started (its record is written from this
  version on; before that the thread's `originator` is the proof).

- **Upgrade the server first, then the supervisors.** Until a host's supervisor is updated, a prompt to one of its Codex sessions
  is refused with `409 host_upgrade_required` and nothing is queued. A prompt queued before the update that a supervisor
  without the feature would claim is failed at claim time instead of being handed over; its dispatch audit row reads
  `expired_unclaimed`. A new supervisor on an old server still works, but a Codex session's working state doesn't flip until
  the server is upgraded.
- **Codex sessions already running when a supervisor updates can't take prompts afterwards.** Updating restarts the supervisor,
  which ends its Codex processes, so those sessions become `degraded` and further prompts are refused
  (`409 managed_state_not_continuable`). Start a new session for the work. Finish or stop managed sessions before updating.
- A script that posts to `POST /sessions/:id/prompt` must send `Content-Type: application/json`, or it gets `415
  unsupported_media_type`. A request with a foreign `Origin`, or (with `DISABLE_AUTH=true`) a `Host` that isn't loopback or
  allowlisted, gets `403 bad_origin`. A client with an API key and no `Origin` is unaffected. A held control lock is still a
  `400`, now with `reason: "control_busy"`.
- Prompts are now routed by the launch's agent type, not the session row's. A session whose stored agent type disagrees with
  its launch has its prompts refused as `launch_mismatch`, permanently; Retry launches a fresh session. To list such rows:

  ```sql
  SELECT s.session_id, s.agent_type, l.agent_type
  FROM sessions s
  JOIN managed_sessions m ON m.session_id = s.session_id
  JOIN launch_requests l ON l.launch_correlation_id = s.session_id
  WHERE s.agent_type <> l.agent_type;
  ```

- Run one supervisor per host credential. A second live supervisor on the same credential marks the first's Codex sessions
  `degraded` and fails their open prompts.
- The `@craze0/agentpulse-mcp` change (error messages for the new refusals) ships in `@craze0/agentpulse-mcp` 0.4.0.

- **Secret masking at ingest (AGEN-146) applies to new rows only.** Rows stored before the upgrade are not rewritten. A session id longer than 200 characters or outside the id grammar is now refused (still `200`, counted as `sessionIdRefused`); every real Claude, Codex, Copilot and OpenCode id passes. The watcher's human gate now holds a turn whose last message or pending tool call contains any `[REDACTED` mask, so an `auto` watcher may hand more turns to a person.

### Security

- **With `DISABLE_AUTH=true`, the whole API now refuses DNS-rebinding pages and cross-site requests (AGEN-92).** Until now only a
  few routes (stop turn, prompt, tool calls, approval decisions, take over) judged the Host, so a page on a name that resolves to
  your machine could read every session and start a launch, and any website could post to `http://127.0.0.1:3000/api/v1/launches`
  or `/hooks` with a `text/plain` body. One gate now runs first on every `/api` and `/app-api` request and answers
  `403 { error: "bad_origin", message }` when the Host isn't `localhost`, an IP address or a `PUBLIC_URL` name, or when a browser
  marks the request cross-site (`Sec-Fetch-Site: cross-site`, or an Origin that isn't allowlisted, the request's own, or a
  loopback origin on the server's own port, or on Vite's 5173 outside production; the Origin's scheme must match the request's). Requests with no Origin and no `Sec-Fetch-Site` (curl, the relay, the supervisor, MCP, hooks) are judged by
  Host only. Auth-on behaviour is unchanged. Still open, filed separately: outside production, a page on Vite's port 5173
  is accepted as a loopback origin (AGEN-152); auth on, `POST /internal/drain` checks no Origin (AGEN-151); `/setup.sh` and the other install scripts are readable
  by rebinding (AGEN-153). On a plain-http LAN server a cross-site GET sends no `Sec-Fetch-Site` or Origin and passes.

### Added

- **OpenCode is observed (AGEN-141).** OpenCode 1.x and 2.x sessions appear on the dashboard with an "OpenCode" badge and an
  "Observed only" hint; AgentPulse can't launch, steer, take over or resume them. A small plugin per OpenCode line runs inside
  OpenCode and posts to the server (8 events on 1.x, 10 on 2.x); `agentpulse setup`, `setup-hooks.sh`, `install-local.ps1` and
  the relay installer write it when OpenCode is found, and `--no-opencode` / `-NoOpenCode` removes it. The agent type is
  `opencode`, accepted by the `agent_type` filters, the MCP `list_sessions` tool and the Setup page. Tested on OpenCode 1.19.5
  and 2.2.6 on macOS. **Upgrade the server first:** an older server stores OpenCode events as Claude Code sessions.
  Things to know:
  - OpenCode 1.x downloads its plugin SDK the first time it finds a plugin and then waits about 70 seconds at each start while
    offline, so setup writes the 1.x plugin only where the SDK is already present or another plugin is loaded, and says so when
    it doesn't. The force option (`--opencode-force`, `-OpenCodeForce`) writes it anyway; it isn't remembered.
  - The plugin applies your exclude rules and sends nothing while they're invalid. A running OpenCode 2 background service
    doesn't see `AGENTPULSE_SKIP` set in a shell: use a rule, or `opencode service stop`. With a rules file present, a one-shot
    `opencode run` sends nothing at exit, so a turn end whose POST hadn't started can be lost.
  - Prompts, tool arguments and output are stored as the other agents' are (masked at ingest since AGEN-146; before that, with no
    redaction before the server); error rows carry only the error's name and HTTP status. The exit-time send uses `/usr/bin/curl`. PowerShell has never been executed.
- **Stop turn on a continued Claude session (AGEN-119).** While a continued session's turn runs, the prompt box shows **Stop turn**
  in place of Send (on a phone the overflow menu has it too, above End session). It ends what Claude is doing and the session
  stays open: the process, the conversation and the session keep going and the next prompt runs. Nothing is signalled (Claude's
  own interrupt is used); a command it was running is ended by Claude, and anything it left in the background keeps running as
  with any stop. The turn's open approval cards close as "stopped" and can't be answered. A Stop turn pressed before the prompt
  reached Claude cancels the send and puts your text back in the box. `POST /sessions/:id/interrupt` is new (6 a minute per
  caller; owner or admin in team mode; a signed-in person or a `manage` key, never `respond`), as is the MCP tool
  `stop_session_turn`. A stopped turn is not an alarm: the session reads IDLE, the timeline line is not amber, and the watcher
  sends no "didn't finish" note. Only continued sessions can be stopped this way (`interrupt_not_supported` otherwise).
- **Continued Claude sessions: tool-call rows record how each call ended (AGEN-122).** A row now carries a structured outcome
  (ran, failed, declined, refused, stopped) and, for a failed Bash command, the exit code Claude printed; nothing is inferred and
  a success has no exit code. The Summary counts an observed tool call without storing its command, and the session classifier
  counts only calls that actually failed. The server now rebuilds the payload of every continued-session timeline row from a
  per-kind whitelist before it is stored.
- **Owner-only tool detail on continued Claude sessions (AGEN-123).** The session's owner (and admins in team mode) can open what
  each tool call ran: **Details** on a call's line and **Show what ran** under a turn's unasked line. Input and output are shown
  with secret-looking text hidden and each cut to 16 KB, kept 7 days (sooner if event retention is shorter), encrypted at rest
  with `AGENTPULSE_SECRETS_KEY` (without it the feature is off and rows show names and outcomes only). A signed-in person only:
  every API key is refused `human_required` and there is no MCP tool. Nothing is kept for a call that touched a path an exclude
  rule covers, or for a Bash command or MCP call while a rule covers a place under the session's directory. New routes
  `GET /sessions/:id/tool-calls` and `/:toolUseId`; migration `0022` adds `fork_tool_calls`.
- **MCP servers on continued Claude sessions (AGEN-121).** Off by default; **Include my fork MCP servers** in the continue
  dialog starts the servers listed in `~/.agentpulse/claude-fork-mcp.json` on that machine (a `0600` file you own, at most 16
  servers). Claude's own MCP configuration, plugins and connectors are never read. Every MCP tool call gets an approval card
  showing the tool's name, the server and the whole input; accepting stays with a signed-in person, and the MCP package's
  `list_pending_approvals` shows such a request as `tool: "mcp"`. Resuming after the file changed is refused
  (`mcp_servers_changed`). Measured on Claude Code 2.1.319 only; account-synced connectors, Linux and Windows are not tested.
- **Subagents on continued Claude sessions (AGEN-120).** Off by default; **Allow subagents** lets Claude start foreground helpers.
  A helper's commands, file changes and fetches ask you like Claude's own, marked "Asked by a subagent"; starting a helper is
  itself a card, approvable only for the built-in `general-purpose` type (a helper you defined and a helper that starts a helper
  can only be declined). A helper that outlives its turn ends the session, which Resume recovers. An Agent call is recorded
  under the tool name `Agent` in its row and detail. Measured on Claude Code 2.1.319 only.

- **Take over a Codex session you started by hand, and resume one whose process ended (AGEN-115).** On a stopped, observed
  Codex session the page offers **Take over**: pick the machine it ran on, and that machine's supervisor resumes the same
  conversation under `untrusted` / `workspace-write`, so prompts, Stop and approvals work from the dashboard. A managed Codex
  session whose process was lost (a supervisor restart) shows **Resume session**. Codex only; a signed-in person only (never
  an API key); a takeover counts as a launch in the day's launch count; the session must have been quiet for 5 minutes. If a
  TUI left Codex's background service holding the thread, the takeover says so and names `codex app-server daemon stop`.
  `POST /sessions/:id/bind` is new and `POST /sessions/:id/resume` is real (it was a 501). A taken-over session can't be
  retried (`409 retry_not_available`), and delete and archive are refused while a takeover is open (`takeover_in_progress`).
  With `DISABLE_AUTH=true` the same posture applies as for approvals: anyone who can reach the server can do it.

- **Prompt box for managed Codex sessions** on the session page, with the reason shown inline when a send is refused and the
  text kept. A Codex send shows "Sending…" until the host accepts the turn. A restarted or too-old host shows why the box is
  blocked and how to continue.
- A managed Codex session now reads Working while a turn runs, including the launch turn, and Waiting when it ends. It was
  Idle throughout. A prompt sent to it counts as seeing the session.
- A failed Codex turn shows as an amber row in Activity and Conversation.
- After a supervisor restarts, the host's Codex sessions are `degraded`, stop reading as working, and age out through the
  inactivity sweep. A replayed report can't make them `managed` again.
- Canary scenario `followup` in `scripts/codex-approvals-live.ts`; the Codex release checklist runs it
  (`deploy/k8s/README.md`).

### Changed

- **⚠ breaking (auth off only): a server run with `DISABLE_AUTH=true` refuses every Host that isn't `localhost`, an IP address or
  a name in `PUBLIC_URL`, and every cross-site browser request.** Opening the dashboard at `http://mybox.local:3000` now shows a
  "This address isn't allowed" page. Fix: add the name to `PUBLIC_URL` and restart, or use an IP or `localhost` (README, "Opening
  an auth-off server by name"). What else reaches the server by a name and stops until then:
  - Claude HTTP hooks, Codex and Copilot hook shims and the OpenCode plugin installed with `--url http://<name>`. Events are
    dropped silently. `agentpulse setup`, `setup-hooks.sh` and the `/setup.sh` script now check for this before writing anything.
  - The relay with a `--url` by name: events stay queued, but a queued file is dropped after 24 hours or 10,000 files.
    `setup-relay.sh` checks, and the relay logs the fix once.
  - The supervisor with `AGENTPULSE_SERVER_URL` by name: registration retries forever, and its offline outbox ages out after 24
    hours. It logs the server's message once.
  - MCP with `AGENTPULSE_URL` by name (the error now says what to set).
  - The Telegram webhook, if you set it through a name that is now refused: add the name to `PUBLIC_URL`, or open the dashboard at
    an accepted address and press **Set webhook** again.
  - Monitors that probe `/health` by service name (`http://agentpulse:3000/...`): probe by IP or `localhost`, or add the name.
  - An IPv6 address with a zone id (`[fe80::1%25en0]`) is refused.
  - A browser page on any other loopback port (`http://localhost:8080`, or Vite moved off 5173) is refused: list that origin in
    `PUBLIC_URL`.
  - A request with `Origin: null` (a `file://` page, a sandboxed or `data:` frame, a redirect-tainted request, some browser
    extensions) is refused.
  - By-IP and `localhost` setups, the Vite dev server (`http://localhost:5173`), and the dashboard on an accepted address are
    unchanged. The Vite dev server's own `allowedHosts` must never be set to `true`.
- **Secrets in stored event and session text are masked (AGEN-146).** Agent text used to be stored exactly as sent, then indexed,
  shared in team mode and served over REST, WebSocket and MCP. It is now masked before it is written, for every agent type: a
  key in a prompt, a command or a tool's output becomes a marker in `events` (content, tool input, tool response, raw payload)
  and in a session's native name, model, branch, task, plan and managed thread titles. Text over 1,000,000 characters keeps its
  head and tail around a marker. Work is sliced and capped per sender, and an event that can't be scanned in time is stored as
  a marker, never in the clear. `GET /api/v1/health` gains `ingestRedaction` counters. Rows written before the upgrade are not
  rewritten. Limits are listed in the README (*Secrets in stored text*).
- **Redaction rules.** The built-in rules now see a token glued to a literal `\n`/`\r`/`\t`, an ANSI colour sequence or a `%xx`
  escape, and `API_KEY_sk-ant-...` (a long distinctive prefix after an underscore or digit). A value that only starts with
  `[REDACTED]` is masked, so a marker can't be used to hide the rest of a secret. These also apply to the watcher, the summary,
  Telegram and push, which redact on the way out.
- **Hook-event watcher gate.** The human gate sends a turn to a person when its last message or pending tool call holds
  any `[REDACTED` mask, because a rule may have swallowed what followed the secret; a benign false-positive mask (for example
  `const token = await getToken()`) now holds the turn too. The risk classes flag only the narrower set of markers that
  stand for withheld text (`redaction_backlog`, `redaction_error`, `over_limit` and similar). `Cookie:` lines and
  `Authorization: Digest`/`AWS4` parameters mask to markers the gate treats as withheld text.

- Web (AGEN-142): an unsent prompt is kept per person and session. It survives switching sessions and reloads, expires after 7 days, and is removed at sign-out. A box shows "Unsent draft" with Discard and Undo. A tab for a session deleted elsewhere closes, and the session page says "Session deleted". The session page and the Hosts page no longer let an older answer overwrite a newer one.
- **Auto-send is off for Codex sessions.** A watcher set to `auto` opens a request for a person on a Codex session, and a send
  that still reaches the backstop is refused as `auto_send_blocked` / `codex_needs_person`. Claude is unchanged. Re-opening it
  is AGEN-112.
- A repeated, identical managed prompt, completion or agent-message row is now stored (Claude too) when its batch has a
  delivery id; the delivery receipt, not the content window, stops a retry.
- `POST /sessions/:id/prompt` answers `409` `host_upgrade_required` and `managed_state_not_continuable`, `403 bad_origin` and
  `415 unsupported_media_type` (see the upgrade notes). The text a supervisor reports as a control action's `error` is cleaned
  and capped at 500 characters.

### Fixed

- **`AGENTPULSE_LEGACY_INIT=false` no longer replays migrations on an existing SQLite install** (AGEN-67). A database born
  by Drizzle and later topped up by the legacy init failed with `duplicate column name: dedup_key`, and a legacy-born one
  with ``table `ai_action_requests` already exists``, because the ledger drifted from the schema. Both paths now reconcile
  the ledger by comparing the schema with what each migration creates. The legacy init also creates `event_embeddings` and
  its scan index whether or not vector search is on.
- **A follow-up prompt to a managed Codex session now runs on that session's Codex thread** (AGEN-91). It was sent down the
  Claude path: a launch with an explicit approval policy failed with a misleading "policy isn't recognised" error, and one with
  the agent's defaults ran `claude --resume` on the Codex session id in the launch directory. The prompt box, a watcher request's Approve,
  Telegram's Approve, and `prompt_session` and `decide_hitl` over MCP all reach Codex now. The follow-up is a new turn under
  the launch's approval policy and sandbox, goes through the same approval card, and sends no override of either.
- A prompt for a Codex session that can't take it is refused instead of reported as sent: the host is too old
  (`host_upgrade_required`), the session's process is gone (`managed_state_not_continuable`), the turn hasn't ended, or the
  last prompt may still be running. The refusal leaves a watcher request open, so it can be retried.
- A failed turn is no longer reported as finished. Notify's note says the turn didn't finish, and the browser notification for a
  session that stops working now says "stopped".
- `Headless*` event names are refused on the hook path (still `200`). A hook could forge a turn end that woke the watcher.

### Known limits

- Measured on Codex 0.163.0 on macOS only. The web checks that need a person were not done: the badge across a real turn, a
  screen reader announcing the inline reason, team mode's owner message, and a supervisor restart mid-turn.
- A follow-up turn doesn't survive a supervisor restart; nothing respawns or resumes the thread yet.
- Phones: the iOS app doesn't offer or decode the new states and refusals yet (AGEN-111). All of it is additive.
- Claude's `stop` still tries the Codex path first (AGEN-110).

## [0.10.0] — 2026-11-04

### Upgrade notes

- If you installed with `install-local.sh --dir ~/.agentpulse` (or any `--dir` that is your home directory, the data directory
  or the log directory), the installer now refuses it, because it deletes `--dir` when it isn't a git checkout. Re-run
  it with the default `--dir`; your data stays in `~/.agentpulse/data`.
- A re-run of `install-local.sh` or `setup-relay.sh` on a machine where no usable Bun is found (1.3.12 or newer, owned by you
  or root, not writable by others) installs the pinned copy in `~/.agentpulse/bun`, which needs `unzip`, and moves the
  services onto it. Pass `BUN_INSTALL` again on each re-run to keep a Bun you chose.
- A re-run of `install-local.sh` is an upgrade, and it restarts both services on systemd and launchd (`--service none`
  starts a new process and leaves the old one). That ends the sessions the supervisor launched: headless and Codex
  sessions on both platforms and, on Linux, terminal sessions it started as its own children. Terminals it opened on
  macOS keep running. The dashboard drops its live connections for a moment. Finish or stop managed sessions before you
  re-run it.
- `install-local.sh` is stricter about what it is given. `--repo` must be an `https://` URL without a user name or token (use a git
  credential helper), an `ssh://[user@]host[:port]/path` URL (port 1 to 65535), a `user@host:path` address, or an absolute path, so installing
  from a fork over SSH still works. A leading `-`, `transport::` forms such as `ext::`, and `file://`, `http://` and `git://`
  are refused. `--ref` can only hold letters, digits, `.`, `_`, `/` and `-`, so a name with `@`, `^`, `~` or `+`, a
  `..`, or a leading `-` is refused. `--host` refuses IPv6 zone ids (`%…`), `*` and anything else outside letters, digits,
  `.`, `:`, `_`, `-` and a bracketed address.
- **Upgrade the server first, then the supervisors.** Migrations 0013 through 0020 run at startup on SQLite and Postgres. Take a
  backup first. On Postgres, 0018 takes a brief exclusive lock on `events` for an `ADD COLUMN`.
- **Update every supervisor that runs managed Codex sessions.** Earlier versions start `codex app-server --listen ws://`, a local
  port any process on the machine could use to answer approvals. Managed Codex now runs over stdio with no listening socket.
  After updating, stop any `codex app-server --listen ws://` a managed session left behind. Restarting a supervisor ends the
  managed sessions it holds, so finish or stop them first.
- An updated supervisor talking to an older server declines every approval itself.
- To pair phones behind an ingress, exempt `POST /api/v1/pair` from forwardauth (see `deploy/k8s/07-ingressroute.yaml`) and set
  `AGENTPULSE_TRUSTED_PROXIES` to the ingress's CIDR. The pairing limiter counts by client address. Registering a phone also needs
  `AGENTPULSE_SECRETS_KEY`, and mobile push needs that and `AGENTPULSE_PUSH_RELAY_URL`.
- `POST /sessions/:id/stop` and `/prompt` now refuse with `409 host_offline` or `409 host_gone` when the session's host can't
  act on them, instead of queueing. A script that relied on queueing for an offline host must retry later.
- A bridge started before a supervisor update warns once and its reports are rejected until the supervisor is restarted and a
  new session is launched.

### Added

- **`@craze0/agentpulse-mcp` 0.3.0** adds `list_pending_approvals` and `decline_approval`.
- **Server support for mobile companion apps.**
  - Pairing (migration 0013): Settings, Mobile, Pair a phone shows a single-use QR code that lasts five minutes.
    `POST /pairing-codes` mints it and `POST /pair` redeems it for a scoped key.
  - A new `respond` key scope reads what `observe` reads and can mark sessions seen and answer watcher requests. It never
    implies `manage`, and it can't answer Codex approvals. `GET /capabilities` tells a client what this server offers.
  - Devices (migration 0014): `POST`, `GET`, `PATCH` and `DELETE /devices`. The push send token is encrypted at rest. Removing a
    paired phone also deactivates its key.
  - Push, off unless configured: payloads are sealed to the phone's key, so a relay can't read them. It covers permission waits,
    finished turns, failures, watcher requests, alert rules, launch status, Ask replies and Live Activities.
  - A native WebSocket client can connect with a `respond` key and gets a filtered, size-limited feed.
  - Watcher requests can be answered from a phone, and the delivery of an approved prompt can be tracked and retried
    (migration 0015).
- **Answer managed Codex approvals from the dashboard** (AGEN-87, migration 0020). A managed Codex session's command and
  file-change requests appear as a card on the session page, showing the whole command or diff, with Approve and Decline. The
  host holds the request and declines it if nobody answers within 20 minutes, so nothing runs by default.
  - Anything that could hide what's being approved can only be declined: redacted text, invisible characters, padding,
    lookalike characters, a command over 4 KiB, a file change with no diff, or a parameter the supervisor doesn't recognise.
  - Accept needs a signed-in person. No API key can accept, even an admin's. MCP gains `list_pending_approvals` and
    `decline_approval` and has no accept, because an agent's own MCP key could otherwise approve itself. No AI path can answer.
  - A person who answers is recorded in an append-only audit table that outlives the session. Timeline events carry fixed text,
    never the command.
  - An excluded session or path is declined locally and reported to nobody.
  - Approvals are answered only on a Codex whose protocol shape the supervisor recognises, and only over https or loopback.
    Otherwise the session page says why they are declined automatically. Measured on Codex 0.163.0 on macOS only. Linux,
    Windows, a real screen reader and streamed `patchUpdated` were not measured. Phones get the push but can't answer yet.
  - Routes: `GET /sessions/:id/approvals`, `GET /sessions/:id/approvals/:approvalId`,
    `POST /sessions/:id/approvals/:approvalId/decision`. Capability `codexApprovals`. `GET /sessions/:id` gains
    `session.hostControl` for managed sessions.
- **Supervisor offline outbox** (AGEN-83, migrations 0018 and 0019). When the server can't be reached, a supervisor keeps managed
  session state and events on disk, bounded and private, and sends them in order when it returns. Managed sessions keep running
  through an outage, and a supervisor holding one no longer exits on a stale heartbeat. Launch status, control status and approval
  requests are never queued. Queued entries are re-judged against the exclude rules before each send, and replays carry a delivery
  receipt so a retry isn't stored twice.
  - The Hosts page shows catching up, back online and offline notices. The timeline shows when a late event happened and says
    how late it arrived. `ManagedEventsLost` marks a gap.
  - The interactive terminal bridge no longer holds a credential or opens a network connection: it writes reports to a private
    spool that the supervisor drains through the same exclude gate.
  - `SupervisorRecord.outbox` and `SessionEvent.occurredAt` are additive and optional.

- **Health and digest pushes** (with mobile push, in a build with AI): `stuck` and `risky` when a session moves into that
  state (snoozes suppress, the first pass after a start only records), and a `daily_digest` at the hour a phone chose
  (`prefs.digestHour`, in its `prefs.timezone`), once per local day, built from the sessions that phone's owner may read.
  The server records the day in the device's `prefs.lastDigestDate`, which a phone's PATCH or re-register can no longer change. Both jobs stop while AI is switched off. Capabilities `healthPush`, `digestPush`. Each replica
  runs its own scheduler.
- **`GET /ai/ask/threads` for a respond key**: lists only the threads that key's caller asked (an admin's respond key and solo
  included). Capability `askThreadsList`.
- **Lighter session reads for a phone** (all opt-in; without the parameters every response is what it was, plus
  `currentTurnStartedAt` on session rows):
  - `GET /sessions?view=card` returns card rows: the fields a list draws, the owner, the `managed` flag, the effective
    `machine`, `currentTurnStartedAt`, a `permissionWait` **count** (never tool ids or inputs) and, for a failed session,
    a short single-line `failureReason` (the launch error, redacted like push text, home-directory paths reduced to `~`, then cut to 120 characters). The columns a card doesn't show are never read. Works with `operational`, `tab` and `total`.
  - `GET /sessions/:id?eventsLimit=&compact=&omit=`: fewer events (0 to 500), events in their compact form, and parts left out
    (`events`, `controlActions`, `reportedByKey`, `claudeMd`, `notes`). Omitted text parts stay as `null`, and `omit=events`
    answers `events: []` (the caller asked for none). A compact read with no `eventsLimit` embeds the newest 50 events; without
    `compact` the default is still 500.
  - `GET /sessions/:id/timeline?beforeId=&compact=`: keyset paging (`id DESC`, exclusive), stable while events are written;
    not combinable with `offset`. A read with `beforeId` or `compact` (and no `offset`) also returns `nextBeforeId`: the oldest
    id of the page when the page is full, else `null`. Plain and offset reads keep the `{ events }` shape. `GET /sessions/:id/events/:eventId/context?compact=` takes the same compact form.
  - A compact event carries only a tiny `rawPayload` subset (the hook's `duration_ms` and `tool_use_id`, and the tool outcome: `exit_code`,
    `success`, `interrupted`, `is_error`; present only when found, omitted otherwise) and no `content`/`toolResponse`/`toolInput`
    over 2 KB (sibling `…Truncated` flags); it is the same form the mobile WebSocket profile uses. Capability `compactToolOutcome`.
  - `GET /sessions/stats` adds `completedToday`, `failedToday` (sessions that ended today, by outcome) and `launchesToday`
    (drafts and rejected requests excluded), and `todayStartsAt` (the server's local midnight as an ISO instant, so a client can
    label "today" honestly). Capabilities: `sessionCardView`, `detailEventsLimit`, `timelineKeyset`, `statsToday`.
  - `sessions.current_turn_started_at` (migration 0017): when the turn in progress began. It rides on every session row and on
    the WebSocket `Session` frame.
- `GET /projects/:id/sessions` rows carry the effective `machine`, as the session list's do.
- Push: `hitl_opened` carries `decision` (`continue` or `ask`); `ask_reply` carries the thread `title` (only for a device that
  shows content, redacted) and `proposalCount` (the thread's requests still waiting on a person).

### Changed

- ⚠ breaking **Stop and prompt refuse straight away on a host that can't act** (AGEN-66). `POST /sessions/:id/stop` and
  `/prompt` answer `409 host_offline` when the host's lease has run out, and `409 host_gone` when it's revoked or removed, with
  nothing queued. They used to wait out the 90 s lock and then fail. `POST /sessions/:id/retry` is refused only for `host_gone`.
  Approving a watcher prompt for such a session answers `409 prompt_not_deliverable`, and the request stays open.
- **Managed Codex runs over stdio.** `managedCodexUrl` and the runtime `url` are gone from new sessions' metadata and from
  `ManagedSessionStart`.
- **Ask: a respond key can stop only a turn it asked.** `POST /ai/ask/threads/:id/cancel` applies the same own-thread rule as the thread read: an admin's respond key and a solo respond key no longer stop another person's running turn (the 404 is the same as for no turn). Manage credentials keep the admin and solo rule.
- **`ask_reply` push targets only phones that can open the thread.** The push still goes to the requester's devices, but a device is skipped when its respond key would get a 404 on `GET /ai/ask/threads/:id`: an admin or solo caller who continued another person's thread, a thread asked by a different ownerless key, and a thread that can't be found push to nobody. A key owned by a person reads every thread that person owns (including one started on the web), so the common case is unchanged. In solo, an ownerless respond key reads only threads that exact key asked; nothing links two ownerless keys to one person, so none is guessed.
- A failed launch's `failureReason` now also reduces `/root/...` and `/var/root/...` to `~`. The scrub is pattern-based (documented in `session-card.ts`): homes in other locations and account names outside a path are not caught.
- **Ask threads belong to whoever asked them** (migration 0017: `ask_threads.owner_user_id` / `owner_key_id`, set at creation).
  In team mode, reading, listing, archiving and cancelling a thread is for the asker (by user, or by key for a key with no
  owner) or an admin; anyone else gets the same 404 as for a thread that doesn't exist. Threads that already exist have no owner,
  so in team mode they are an admin's alone (**threads from before this change that members used to see become admin-only
  in team mode**); solo mode is unchanged. A phone's respond key can read a thread it asked
  itself (`GET /ai/ask/threads/:id`), even an admin's respond key and even in solo mode: a respond key never reads another's thread. A turn that names a thread id its asker can't reach starts a new thread instead.
- `GET /sessions?status=archived` matches the archive flag or the legacy status (it matched only the legacy status, which new rows
  never carry, so it listed nothing).
- Migration 0017 also adds `idx_launch_requests_created_at` and two partial indexes on `ask_threads` (active threads by owner).
- **Search: `sessionStatus=archived` finds sessions archived by the flag** (and rows with the legacy status), on both search
  backends and in Ask's "show me archived" queries.
- The launch preview and template validation no longer warn that the working directory "does not exist on this machine": the
  check ran on the server's own disk, which is the wrong machine for a remote supervisor (the supervisor checks the directory
  when the launch starts).
- The install commands the dashboard hands out are `curl -fsSL`, and `curl -fsSL --proto '=https'` for an https server, so an HTTP
  error no longer pipes an error page into bash and a redirect can't step down to plain http.

- **A HITL decision from the dashboard or a phone says who may answer, then
  uses the watcher's one send path.** The proposal route, the inbox decide route
  and batch decline judge the caller (owner or admin, `custom` needs `manage` or
  a signed-in person, an approve carries the hash of the prompt shown) and hand
  the answer to the same dispatch the watcher uses, so a person's send is
  audited, checked against the kill switches and the turn it was made for, and
  queued with the delivery record in one transaction. A refusal before anything
  is queued (`prompt_not_deliverable`, `stale_proposal`, `launch_missing`, ...)
  leaves the request open. The decision response gains `controlActionId` and
  `delivery`, and `GET /ai/proposals/:id/delivery` reports where the prompt went
  (`POST /ai/proposals/:id/delivery/retry` re-sends a failed one). Telegram keeps
  its release behavior: the channel route calls the same dispatch directly.
- **Team mode: the inbox, snooze and decisions follow session ownership.** A
  member sees only the items of sessions they can read, can no longer decide,
  snooze or unsnooze another member's items (403), and sees no action requests
  (admins do). Solo mode is unchanged.
- **Ask replies are no longer lost when the page or app closes mid-answer**: a
  turn that has started finishes and saves its reply; a phone is notified.
- **Stricter, and visible to API clients** (S5 fix round 1):
  - Approving a HITL request must send `promptHash` (or the web's `promptSha256`) for every caller (400
    `prompt_hash_required`; 409 `prompt_changed` when the prompt moved). Approving a request with no prompt is refused
    (409 `not_approvable`), where the inbox decide route used to mark it applied.
  - A request the watcher opens expires after 20 minutes, any other a day after it opens (`expiresAt`), is refused after that
    (409 `expired`), and the watcher sweep closes overdue ones.
  - `/sessions/:id/prompt`, `/sessions/:id/stop` and the watcher PUT/DELETE are owner-or-admin in team mode (403 `not_owner`).
    A key with no owner is refused on them in team mode unless it is a kept admin service key, and an approved stop action
    request needs the same. Stopping also takes the session's control lock with a guarded write (409 when another action holds it).
  - In team mode a member's `GET /ai/action-requests` is empty, and a refused action-request decision no longer echoes the request.
  - A key with no owner in team mode gets an empty inbox with a `notice` explaining why.
  - Batch decline caps each list at 200 ids (400 `invalid_ids` past that or for non-strings). Its `closed` count now counts only
    requests it actually closed (an already-answered one is no longer counted), and closing by session id writes an audit event per request.
  - Errors that were sentences (`Empty prompt`, `Proposal not found`) are now codes (`empty_prompt`, `not_found`) with the
    sentence in `message`.
  - A delivery whose lock ran out reads `unknown` (it may have run), not `failed`; retrying it needs `confirm: true`.
  - New: `POST /ai/ask/threads/:id/cancel` stops an Ask answer that is still being written (the asker, or an admin in team mode).
    It answers `{ok:true, stopping:true}`: the turn ends at its next stream event. A thread already streaming a turn takes no
    second one (409 `thread_busy`).
  - Round 2: `POST /sessions/:id/retry` (it clones the launch) and `GET /sessions/:id/control-actions` (prompts and environment)
    are owner-or-admin in team mode, and the retry answer no longer carries the clone's `env`, `claimToken` or `launchSpec.env`.
    In team mode `POST /ai/action-requests/:id/decide` is an admin's (403 `admin_required`, before the request is looked up),
    so a member who used to approve an action on their own session must ask an admin.
  - Round 2: Requests opened before expiry existed expire a day after they were created, an overdue request is no longer offered in the inbox,
    the sweep announces what it closes, and a delivery older than a day can't be retried.
  - Round 2: with authentication switched off the operator can send custom prompts.
  - Round 3: `GET /sessions/:id` no longer embeds another member's control actions (their prompts) in team mode: `controlActions` is
    present only for the session's owner, an admin, and in solo. A control action's launch `env` is never returned by any read, and
    the prompt/stop answers omit it too.
  - Action requests are decided by admins only in team mode. A session's owner acts directly through the owner-checked
    stop, archive and delete routes (`POST /sessions/:id/stop`, `PUT /sessions/:id/archive`, `DELETE /sessions/:id`), not by
    approving an action request. Requests the AI raises for an owner's session are for an admin to approve.
- New: `inbox_changed` WebSocket message, `promptHash` on decisions (409
  `prompt_changed`), and `ask_reply` push.
- **⚠ breaking: a launch's approval policy and sandbox mode are now enforced.**
  Until now the supervisor recorded `approvalPolicy` and `sandboxMode` and never
  applied them, so every agent ran with its own defaults whatever a template said.
  The supervisor now turns them into the agent's real settings, from one mapping
  (`src/shared/launch-privileges.ts`) that the server uses too, so the preview shows
  exactly what will run. An existing template that sets either value changes how its
  agents run:
  - Claude Code: `manual`, `suggest` and `untrusted` start it with
    `--permission-mode default`. `default` or unset adds no flag. A headless Claude
    launch has nobody to approve tool calls, so with this mode anything that needs
    permission is denied; the preview warns about it.
  - Codex (managed): `manual`, `suggest` and `untrusted` start the thread with
    approval `untrusted`; the sandbox modes `read-only`, `workspace-write` and
    `danger-full-access` are passed through unchanged. `default` or unset adds
    nothing and Codex uses its own config. The launch record shows what Codex
    reported it applied, and a launch fails if Codex reports a narrower guarantee
    than requested (a different sandbox, network access on, extra writable roots).
  - Not supported, refused with a clear error on save, preview and launch (never run
    with defaults): approval `auto` and `on-failure` for both agents; sandbox
    `read-only` and `workspace-write` for Claude Code, which has no sandbox flag
    (`danger-full-access` is accepted for Claude and means what Claude already does:
    no sandbox). Templates that carry these values are not rewritten; the template
    list and editor flag them, offer an explicit change (to `manual`, or clearing the
    sandbox), and the template API returns `privilegesUnsupported` with the suggestion.
  - Unset or `default` is the agent's own default, with no flag. For both agents that
    default can be widened by the user's and the project's own settings
    (`.claude/settings.json` `defaultMode`/`permissions.allow`, Codex `config.toml`,
    hooks); the preview and launch record say so and mark Claude's default permissive.
  - A launch with a policy or sandbox set is only sent to a supervisor that advertises
    `enforces_launch_privileges`. Update supervisors before relying on it; an older one
    is refused such launches at validation, routing, retry and claim time, and a launch
    whose supervisor reports different flags is failed.
  - The host re-checks every launch and resume directory: `..` segments are refused, the
    directory must resolve under a trusted root before any prelaunch action runs, and the agent is
    started in the real path that was checked. A seed file name must be a plain file name.
    Env names must be plain names (letters, digits, underscores), and `AGENTPULSE_*`, `GIT_*`,
    `XDG_*`, `SSH_*`, `NPM_CONFIG_*`, shell-startup and proxy/CA variables are refused too.
    A claim now carries `expectedEnforcedArgs`; a supervisor whose own mapping disagrees refuses to start.
  - Launches are also refused if their env sets variables that change where the agent
    reads its settings or what it runs (`HOME`, `PATH`, `NODE_OPTIONS`, `CLAUDE_*`,
    `ANTHROPIC_*` other than the API key and model, `CODEX_*`, `OPENAI_*` other than the
    API key and model, `DYLD_*`, `LD_*`, and similar), and a task prompt that starts
    with `-` is refused. Prompts are also passed after `--` so they can never be read
    as options.
  - A resume runs in the launch's directory (not the one the agent last reported), and
    the host re-checks it against its trusted roots.
- `GET /launches` returns only the caller's launches in team mode (admins see all), is
  paged (`limit` up to 200, default 50, and `offset`), never returns claim tokens, and
  returns env values redacted in list rows. `GET /launches/:id` answers 404 for another
  user's launch.
- `POST /launches` accepts `metadata.clientRequestId` (1-128 printable characters) as an
  idempotency key per requester for 48 hours: a repeat of the same request returns the
  first launch with 200 and `idempotentReplay: true`, a different request under the same
  key is 409. Client-supplied `launchSpec.prelaunchActions` are refused.
  Migration `0016_launch_idempotency_key` adds the column on both dialects.

- **`install-local.sh` installs a pinned Bun and checks everything first** (#38). On Fedora and other systems without `unzip`,
  the old script stopped silently at "Installing Bun…". It now:
  - lists what it needs (`curl`, `git`, `python3` when the supervisor or the hooks will be set up, and `unzip` plus `shasum`
    or `sha256sum` when it has to install Bun) with the package-manager command, and installs nothing until they're there.
    `python3` isn't needed with `--skip-supervisor --skip-hooks`, or with `--disable-auth false` and no `--api-key`, which
    skips both;
  - downloads the pinned Bun 1.3.12 release and checks its SHA-256 instead of piping bun.sh's script into bash. It puts it in
    `~/.agentpulse/bun`, or in `$BUN_INSTALL/bin` if `BUN_INSTALL` is set, and no longer edits your shell rc files;
  - uses a Bun of 1.3.12 or newer from `~/.bun` or your `PATH` if it finds one (with a `BUN_INSTALL` other than `~/.bun`,
    only `$BUN_INSTALL/bin/bun` is considered, not `PATH`). An older Bun is no longer used: the pinned copy
    goes into `~/.agentpulse/bun` and the old one is left where it was. This also applies when `BUN_INSTALL` is the `~/.bun`
    that bun.sh writes into shell profiles. Any other `BUN_INSTALL` that holds an unusable Bun is refused;
  - runs every check (arguments, paths, the service directory, which Bun, the tools) before it writes a file; the only
    thing it does earlier is remove group/other write from its own `~/.agentpulse` directories;
  - makes the services run the Bun it actually chose. Before, the unit and plist always pointed at `~/.bun/bin/bun`, so an
    install whose Bun was only on `PATH` produced a service that couldn't start. The service `PATH` keeps `~/.bun/bin`
    after it only when that directory exists and isn't group/world-writable or owned by someone else;
  - makes `~/.agentpulse`, its `logs` and (by default) its `data` directory mode 700, whatever the umask. A `--data-dir` you
    chose is left as it is, with a note if other users can read it;
  - writes the systemd units and launchd plists with mode 0600 and, on a re-run, applies them: systemd units are enabled and
    then restarted (it was `enable --now`, which leaves a running unit as it is) and launchd plists are unloaded and loaded
    again. `--service none` doesn't restart anything; it starts a new background process;
  - refuses, before the clone and build, a service file that is a symbolic link, and creates the service directories so
    they aren't group-writable;
  - XML-escapes `PUBLIC_URL` and `HOST` in the plists. A `PUBLIC_URL` containing `&` used to produce a plist launchd
    rejected;
  - validates `--port`, `--disable-auth`, `--api-key`, `--public-url`, `--host` (letters, digits, `.`, `:`, `_`, `-` or a
    bracketed IPv6 address), `--ref` (letters, digits, `.`, `_`, `/` and `-`; no leading `-`, no `..`) and `--repo` (see
    the upgrade notes). A URL for `--public-url` or an `https://` `--repo` can't hold a quote, `$`, `;`, `<`, `>` or a space.
    A user name or token in an `https://` `--repo` is refused (it would be kept in `.git/config` and show in git's
    command line); use a git credential helper. It gives git `--` before the repository, builds the `--service none`
    environment without word splitting or globbing, exports only the settings it wrote itself, and keeps the values off
    every command line;
  - refuses a `--dir`, `--data-dir` or log directory that isn't an absolute path of letters, digits and `/ . _ + - @`;
    refuses a `--dir` that is, or contains, your home directory, `~/.agentpulse`, the data directory or the log
    directory; and refuses to delete a `--dir` that exists, isn't a git checkout and isn't an older copy of AgentPulse;
  - answers `--dir` (or any option that takes a value) with nothing after it with "needs a value" instead of a shell error;
  - runs git, `bun install` and the build under a umask that keeps the checkout from being group-writable. Before it runs
    git in an existing default checkout (`~/.agentpulse/app`) it removes group/other write from everything in it, including
    `.git/config` and the hooks, without following links, and it refuses the run if any file in it belongs to another user.
    It also refuses the default checkout if its `.git` is a symbolic link or a git file, or if there is a symbolic link
    anywhere under `.git`, since a link could point git at configuration or hooks kept somewhere else. A checkout in a
    `--dir` you chose is not changed, but one (or its `.git`) owned by another user is refused too;
  - refuses a `~/.agentpulse`, `~/.agentpulse/bun` or `~/.agentpulse/bun/bin` that is a symbolic link (it must be a real
    directory), checking and tightening one level before the next, and never changes the mode of a directory through a link.
- **`setup-relay.sh`** (#38) shares the same Bun handling:
  - It looks for a Bun of 1.3.12 or newer in `$BUN_INSTALL` (or `~/.bun`) first and then on `PATH`. Before, `PATH` came
    first, so a re-run can switch the relay service to the `~/.bun` Bun and restart it;
  - it skips a Bun that is group-writable or owned by someone else (Homebrew's, in macOS group `admin`, is accepted) and
    uses the private pinned copy instead. For a Bun that is a symbolic link this covers where the link leads too: the
    directory of every link in the chain and of the target, and every directory above each of them, must be owned by you or
    root and not writable by others (a sticky directory such as `/tmp` is fine above one). `install-local.sh`
    applies the same rule;
  - it checks for `unzip` and a checksum tool before it asks for the key;
  - it refuses a `~/.agentpulse`, `bun` or `bun/bin` that is a symbolic link, before it asks for the key;
  - it refuses a `HOME` whose path holds anything but letters, digits, spaces, UTF-8 text and `/ . _ + - @` (non-ASCII text
    needs `iconv` to be checked);
  - it removes group/other write from its own `~/.agentpulse` directories, and a first-run `~/.agentpulse` is created
    mode 700 before Bun is fetched into it.

### Fixed

- **Security: a managed Codex session no longer opens a local port** (AGEN-87). Any process on the machine could use the old
  `--listen ws://` listener to answer that session's approvals. See Upgrade notes.
- **The dashboard stays on screen during a server outage** (AGEN-85). A foreground request that gets no answer probes `/health`
  first. It reloads only when the answer looks like a blocked sign-in redirect. No answer, or a 502, 503 or 504, shows a notice and
  keeps the page's state, where it used to reach the browser's error page.
- **A paused dashboard socket recovers by itself** (AGEN-86). It tries one upgrade every 2 minutes, skipping its turn while the tab
  is hidden or an outage is on.
- A supervisor no longer exits when registration hits a network error during an outage. It retries with backoff.
- **`install-local.sh` no longer stops silently at "Installing Bun…" when `unzip` is missing** (#38). It names the missing
  tools and how to install them, and exits nonzero.
- **`setup-relay.sh` likewise names a missing `unzip` or checksum tool** (#38), with the install command, before it asks for
  the key, and exits nonzero.
- **Backup sidecar:** the probe in `run-backup.sh` that checks the source database can be opened now has a busy timeout. Under
  a concurrent writer it could get `SQLITE_BUSY` and exit 2 ("cannot open source db").

## [0.9.0] — 2026-10-24

### Upgrade notes

- Schema migration 0012 runs at startup on SQLite and Postgres. It adds two
  watcher columns, a report table and an append-only dispatch audit table.
  **Take a backup first:** on the first start the watcher's old no-op run rows
  (trigger-less `manual` runs with no proposal) are deleted, and that can't be
  undone. The startup log line `watcher_maintenance` reports what was removed.
- Existing watchers keep Continue on and Notify off. Existing `auto` watchers
  become `ask_on_risk`, and requests that were waiting for an answer are
  superseded. To use `auto` again, confirm it from the dashboard and turn off
  "Pause automatic prompt sending".
- Approving a watcher proposal now sends the prompt to sessions AgentPulse
  launched (see Changed).
- Telegram channels enrolled in a group chat must be re-linked before they can
  approve or ask; private-chat channels keep working. In team mode, channels
  created before this release refuse approvals until an admin re-links them.
- With authentication disabled, the same-origin check for state-changing
  routes accepts a request only on a loopback or allowlisted host.
- The session-summary call limit rises from 120 to 360 seconds
  (`AGENTPULSE_SESSION_SUMMARY_TIMEOUT_SECONDS`); set the same value on every
  replica.

### Added

- **Notify mode.** A watcher can now write a two-line status note for you when a turn ends
  (finished, looks stuck, or waiting for you), from what happened since the last
  note. It appears in the AI tab, as a new inbox item that clears when you open the
  session, and, if you assign a channel, in Telegram. It never sends anything to the agent. New
  watchers start with Notify on and Continue off; change that under Settings, AI
  watcher ("New watchers start with"), and per session in the AI tab.
- **Pause automatic prompt sending** (Settings, AI watcher), on by default. While it is on, a
  session set to `auto` opens a request for you instead of sending.
- **A dispatch audit trail.** Every prompt the watcher sent, or refused to send, is recorded in
  an append-only table that is not deleted with the session.
- **Telegram message detail** per channel: Minimal (the default: session name, verdict and a
  generic reason) or Full (adds the note and the suggested prompt, redacted). Full is never
  available for a group chat. Telegram is a third-party service.
- Telegram channels can be re-linked from Settings without losing the sessions that point at
  them.
- `AGENTPULSE_WATCHER_TIMEOUT_SECONDS` (default `90`, range 10 to 1800): the time limit of each
  watcher model call.
- **A provider for quick calls.** Settings, AI: "Use for quick calls" on a
  provider sends the short helper calls (Ask intent checks, query expansion,
  alert-rule checks) to it first, so they no longer queue behind a long call
  such as a session summary on a single model server. Answers and summaries stay
  on the default provider. If the quick provider fails or times out, the call is
  repeated once on the default provider and the quick provider is skipped for a
  minute. The quick provider gets its own short limit. Unset keeps today's behaviour.

- `AGENTPULSE_ASK_ANSWER_TIMEOUT_SECONDS` (default `180`, range 30 to 1800): the
  time limit of the model call that writes an Ask answer and of a per-session
  Q&A answer. The Q&A limit was 60 seconds.
- `AGENTPULSE_AI_FAST_PROVIDER_TIMEOUT_SECONDS` (default `5`, range 1 to 60): the
  time limit of the attempt on the quick-calls provider, before the call is
  repeated on the default provider.
- `AGENTPULSE_AI_HELPER_TIMEOUT_SECONDS` (default `20`, range 5 to 300): the
  time limit of the short helper calls (Ask intent classifiers, query expansion,
  alert-rule yes/no check). They were 8 and 15 seconds.
- `AGENTPULSE_SESSION_SUMMARY_TIMEOUT_SECONDS` (default `360`, range 30 to 1800):
  the time limit of one session-summary model call, per call (the repair call
  gets it in full). Use the same value on every replica. See the README's
  "Session summary" section.

### Changed

- **⚠ breaking: approving a watcher proposal now sends the prompt.** For a session AgentPulse
  launched, Approve (in the app or in Telegram) types the prompt into the agent. For any other
  session, Approve is replaced by Copy prompt and Dismiss, and the Telegram message has no
  Approve button. Approval is refused if the session has moved on, the request expired (20
  minutes), or the text changed after you opened it. An approval is queued for the host
  even if it is offline at that moment; only `auto` requires a live host.
- **⚠ breaking: the `auto` policy sends only fixed nudges.** It can send "retry the failed
  step", "run the tests" or "summarize status" and nothing the model wrote. It must be confirmed
  from the dashboard (not with an API key), is paused until "Pause automatic prompt sending"
  is turned off, and is limited to 6 sends an hour per session and 20 overall. Editing the
  system prompt, provider or limit asks for a new confirmation. **Existing `auto` watchers were
  switched to `ask_on_risk`.**
- **⚠ breaking: `auto` never sends while the agent is asking a question or a permission prompt
  is open**, and a "keep going" nudge (`proceed`) is no longer sent automatically.
- **⚠ breaking: Telegram taps and messages are accepted only from the enrolled account in a
  private chat.** Channels enrolled in a group must be re-linked to approve or ask from
  Telegram; channels enrolled in a private chat keep working. In team mode a channel belongs to
  the person who created it, and only that person can re-link it; channels created before this
  release belong to nobody, refuse approvals until an admin re-links them, and the admin who
  does becomes the owner. Enrollment codes are longer and expire after 15 minutes.
- The watcher now wakes when a turn ends (after a 10 second wait for a follow-up) instead of on
  every event, for sessions that report through hooks as well as managed ones.
- "Max continuations" now counts automatic sends only; approving a suggestion yourself never
  uses it up, and re-enabling a watcher no longer resets it (the AI tab has a Reset button).
- Changing a session's watcher and deciding a proposal are checked against the session's owner
  (or an admin) in team mode, validate their input strictly, and are written to the audit log.
  The AI pause and kill switches stay global settings that only a team admin can change.
  Turning `auto` on, resetting the counter and switching the pause or kill off need a signed-in
  person, not an API key.
- Every Telegram message the watcher sends is redacted of secrets and has home paths shortened.
- **Session summary time bounds follow the new call limit, for every install.**
  The per-call limit rises from 120 to 360 seconds, the lease on a running
  summary from 300 to 780 seconds (2 x the limit + 60), and the watchdog from
  5 to 13 minutes. A hung call now holds a generation slot for 13 minutes, and on
  Postgres a stuck `generating` row is recovered only at the lease. The failure
  breaker window is the longer of 10 minutes and two leases and a minute (27
  minutes at the default), and a forgotten subject is dropped after the longer
  of 60 minutes and that window. A running generation is aborted when it is
  released (watchdog, lease or shutdown), so its connection closes.
- **LLM responses are capped**: a success body or stream at 8 MiB, an error body
  at 4 KiB. Over the cap is a provider error.

### Fixed

- **The watcher never woke for sessions that report through hooks.** It listened for events
  only managed sessions emit; a hook-observed session was never watched.
- **The max-continuations cap never applied, and reset when a watcher was re-enabled.**
- **Inbox approvals skipped the safety filter** that the other approval routes applied.
- **Telegram approvals, action buttons and Ask messages were not tied to their chat or user**,
  and the enrollment code was short, never expired and had no failure limit. Any operator could
  list every Telegram channel and see pending enrollment codes.
- **Proposals never expired**, a stuck pending proposal stayed pending forever, and a corrupted
  kill-switch value did not stop AI.
- The watcher no longer leaves one no-op run row per event: existing rows are removed once at
  startup (see the upgrade notes).
- **Ask no longer shows a model's truncated reasoning as its answer.** A model
  that thinks before it answers could spend its whole output budget on
  reasoning and return an empty reply; the OpenAI-compatible adapter then
  passed the reasoning text on as the answer. An empty reply is now an error
  (with the finish reason in the message) for every caller, streamed or not.
  Every call that produces an answer or a decision (the Ask answer, per-session
  Q&A, query expansion, the alert-rule yes/no check, the watcher) now asks the
  provider to skip its reasoning phase, as the session summary and the intent
  classifiers already did.
- **A failed query expansion no longer costs every Ask question its timeout.**
  The optional expansion step now asks with reasoning off and a small token
  budget, and after a failure it is skipped for two minutes.
- **"What sessions are going?" answers from the Working state.** It was
  searched as the text "are going" and listed any session whose events
  contained the word. Phrasings that mean the state (going, running, working,
  in progress, right now, "what's running") now list the sessions the
  dashboard shows as Working, filler words no longer become a search, and a
  classifier failure note no longer repeats the classifier's internal error.
- **Ask follow-ups keep their subject.** A message that points
  back ("what did it change?", "and the other one?") starts from the sessions
  the previous answer was built from instead of resolving on its own. A new
  subject the message names outranks them.
- **The "stuck" badge no longer fires on sessions that merely mention errors.**
  The repeated-failure rule counted any tool output containing "error",
  "failed" or "exception". It now counts failed tool calls (a failure hook the
  user did not interrupt, or a non-zero exit code), which also catches real
  failures the old rule missed. Inbox and digest entries that came from the old
  rule clear on their own as sessions are re-evaluated.
- **Vector search no longer stops indexing new events while the server runs.**
  Events delivered by hooks were only embedded by a backfill at startup, so the
  index fell behind until the next restart, and a provider outage during that
  backfill left a backlog. A background pass now runs every minute in small
  batches (100 batches of up to 32 events at most, a short pause after each),
  and works off any backlog on its own. While the embedding provider is down
  it retries after a growing wait (up to 5 minutes), each time with a single
  probe request first, and resumes by itself when the provider returns; no
  restart or rebuild is needed.
- **Session summaries on slow local models no longer always time out**.
  A summary call longer than 300 seconds was cut by Bun's own fetch limit
  whatever the configured timeout; that limit is now lifted, so the configured
  limit is the real one. A provider that stops sending in the middle of an
  answer is now a timeout (the Summary tab says so) rather than an internal
  error, and the same applies to the AI watcher, Ask and the classifier. An
  immediate provider 5xx (including 502, 504 and 524) is reported as a provider
  error, no longer as a timeout. The failed-summary message now names the
  current model and limit and the setting that raises it. The unknown-outcome
  daily ceiling is charged to the day the call started, not the day it ended.

## [0.8.1] — 2026-10-20

### Upgrade notes

- No schema change. On the first inactivity sweeps after upgrading (it runs
  every 60 seconds), managed sessions whose host stopped heartbeating complete,
  so the Active tab can shrink at once. They reopen if their host comes back
  and posts a hook.
- Optional: set `AGENTPULSE_MANAGED_SESSION_MAX_SILENCE_HOURS` to change the
  72-hour ceiling below.

### Fixed

- **Sessions of a host that stopped heartbeating no longer stay Active
  forever** (AGEN-76). A supervisor now counts as connected only while its
  heartbeat lease is unexpired, decided in one place for the inactivity sweep,
  the AI watcher and classifier, and the launch recommender. Previously the
  stored `supervisors.status` was never cleared on expiry, so a host that
  vanished kept protecting its managed sessions indefinitely. Sessions already
  stuck this way complete on the first sweep after upgrade, and open dashboards
  are told.

### Added

- `AGENTPULSE_MANAGED_SESSION_MAX_SILENCE_HOURS` (default `72`, range 1 to 720):
  a managed session silent longer than this stops being exempt from the sweep
  and completes, even while its host is heartbeating (for example a terminal
  bridge that died). 72 hours outlasts a weekend.

### Changed

- **The watcher routes to a human for hosts whose lease has expired.** Such a
  host now reads offline to the AI watcher and the session classifier, even if
  its stored status says connected: no continue or report is attempted, auto
  dispatch goes to human review, and the card badge shows
  `blocked/supervisor_offline`. The launch recommender no longer suggests such a
  host.
- **A sleeping laptop's managed sessions now age out like unmanaged ones** once
  the host's lease lapses (idle after 5 minutes, completed after 30). Nothing is
  lost: the next hook reopens the session as `active`.
- Sessions completed this way stay `managed` and controllable: `managed` means a
  supervisor launched the session, not that it is live. A prompt or stop queued
  for a dead host waits until that host returns.
- **The MCP server package is published to npm as `@craze0/agentpulse-mcp`**
  (the maintainer's own npm scope). `agentpulse mcp install` and the package
  README now print `npx -y @craze0/agentpulse-mcp@<version> serve` (still pinned
  to an exact version). The installed command is still `agentpulse-mcp`. The
  scoped name in earlier release notes, under the `@agentpulse` npm scope, was
  never published and is not ours: that scope belongs to an unrelated project,
  so nothing should be installed from it. The unscoped `agentpulse-mcp` can't be
  used either: npm refuses it as too similar to the existing `agent-pulse-mcp`.
  Nothing was ever published under the other two names, so there are no installs
  to migrate. 0.2.0 is the first published version (with npm provenance). The
  older notes below are left as written.
- **`@craze0/agentpulse-mcp` 0.2.1** is published by the release workflow through
  npm trusted publishing (GitHub Actions OIDC), with no long-lived npm token. The
  package's `bin` path is normalized to `dist/cli.js` (npm warned about the
  `./` prefix on publish); the installed command and the tools are unchanged.

## [0.8.0] — 2026-10-05

### Added

- **Session summary (Labs, off by default).** A Summary tab on each session
  with an on-demand summary: what the session set out to do, what changed,
  what was checked, what is unfinished, the next actions, and a handoff you can
  copy into another agent. Turn it on under **Settings → Labs → Session
  summary**, or with **Turn on** on a session's AI tab; AI must be enabled and a
  default provider set. Nothing is sent to your provider until you press
  **Summarize this session**, and the button shows the most one summary can
  cost before you press it. A summary is a snapshot: when the session moves on
  it says so, and **Update** makes a new one.
  What makes it checkable: the model cites numbered events from the session,
  and the server confirms each one exists and what kind of event it was and how
  it ended. A claim nothing recorded confirms is marked "Agent's claim only".
  A test or build the session ran and that failed can't be reported as passed
  (the server replaces the result with "unknown" and marks it adjusted), nor
  can a pass count when an edit came after it. An outcome of "completed" is
  held to "in progress" while the session is still working or waiting on a
  permission.
  What is sent to the provider: the session's prompts, agent replies, notes,
  current task, plan summary, commands and file paths, with known secret
  patterns masked first. Command output is sent only for a failing test or
  build, and only its first and last 300 characters. A command that reads a
  credential file is withheld entirely.
  What it does not do: it is never automatic, and it is a summary of what hooks
  reported, not an audit. The "check before pasting" notice on a summary that
  looks like it carries instructions is a heuristic tripwire, not a control; see
  the README's "Session summary" section for the list of limits.
  Operators: migration sqlite `0011` / postgres `0011` adds the
  `ai_session_summaries` table; the retention pass deletes expired summaries
  (below); the request limits, generation slots and breaker are per process;
  after a restore or bulk load run `VACUUM (ANALYZE) events;` (see
  `deploy/k8s/README.md`). New routes: `GET` and `POST
  /api/v1/ai/sessions/:sessionId/summary` (manage-scoped; `?poll=1` for the
  polled view).

### Changed

- **A session summary no longer charges a call that cannot have been billed.** A refused
  connection, a DNS or TLS failure before the request left, and any 4xx other than 499 cost
  nothing; a 499, 504, 524, timeout or mid-call drop is charged the single-call maximum; other
  5xx the priced input. Three maximum-charged failures by one caller within ten minutes make that caller's new summary
  requests from that caller answer busy for 5, then 10, 20, 40 and 60 minutes on each consecutive re-open, until one of their calls succeeds; a session charged the maximum stays shut for 10 minutes; and once unknown-outcome charges reach 25% of the daily cap in a local day the summary feature answers with the budget refusal until the day rolls over (all per process).
- **Recorded AI spend for Anthropic providers reads higher than before.** It was
  under-counted: Anthropic reports input tokens without the cached ones, and the
  old formula subtracted the cached reads from them anyway, and never billed cache
  creation at all. The price is now input tokens, plus cache creation at 1.25 times
  the input rate, plus cache reads at the cache-read rate. This changes the figure
  the watcher, Ask and launch recommendations record against the daily cap. Other
  providers are unchanged.
- **The retention pass also deletes expired session summaries.** A stored summary
  generated before the retention cutoff (and a summary row left generating past its
  five-minute lease by a crash) is deleted in batches of 500, after the events
  batches, under the same advisory lock on Postgres. Retention is off by default.
  `GET /api/v1/health` reports `retention.lastRun.summariesDeleted` beside
  `rowsDeleted`. "Only the `events` history ages out" is no longer true when
  retention is on.

- **The watcher redacts more, and the watcher and Ask strip more invisible
  characters.** The redaction changes apply to what the watcher sends to a model
  provider (its transcript, and now also the CLAUDE.md excerpt in its system
  prompt, which was sent as written) and to the redaction preview in Settings.
  Ask does not redact. The redactor now also masks quoted and YAML secret values
  (`"password": "..."`, `"accessToken": "..."`, `api_key: ...`, including one
  level of escaped JSON), passwords in URLs (`scheme://user:pass@host`, an empty
  user, a password containing `@`, and a token alone as the userinfo),
  private-key blocks of any length (including legacy encrypted keys and PGP
  blocks), `Cookie` / `Set-Cookie`, `Authorization` (Bearer, Basic, Token,
  Digest, AWS4, JSON form) and `X-Api-Key` / `X-Auth-Token` headers,
  `--password` / `--token` / `--secret` / `--api-key` flags (and their
  `--client-`, `--access-`, `--auth-`, `--api-`, `--refresh-` and `--bearer-`
  forms), `curl -u user:pass`, quoted env values with spaces
  (`PASSWORD="my pass phrase"`), more env names (`SECRET_KEY`, `SIGNING_KEY`,
  `ENCRYPTION_KEY`, `PASSWD`, `PASS=`, `CREDENTIALS`), and Stripe live, Hugging
  Face, GitLab, npm, GitHub fine-grained and Slack (`xapp-`, webhook URL)
  tokens. Both the watcher and Ask now strip the whole variation-selector
  ranges (FE00-FE0F and E0100-E01EF), the Unicode tag block, the byte order
  mark, soft hyphens, word joiners, bidi controls, hangul fillers and C1
  controls. The existing env-assignment rule is rewritten to run in linear time
  (a 100 KB run of `A_A_A_...` took 7 s), and a value can no longer start on
  the line after `=`.
  Not every ordinary line is untouched: a few over-matches are accepted
  (`const token = await getToken()`, the word after a secret flag in prose such
  as "no --api-key was provided", a line that starts `cookie: a=b`), and a
  YAML value that looks like a type or resource name (`password: SecretStr`,
  `secret: my-secret-name`) is left alone, as is a CamelCase or all-lowercase
  hyphenated passphrase. Rules you add in Settings run after the built-in ones
  in the watcher, so a rule of yours for a shape the built-ins now catch stops firing; session
  summaries use the built-in rules only.

## [0.7.2] — 2026-10-04

### Added

- **Filter or group the dashboard by machine.** A Machine select narrows the
  dashboard to the sessions on one machine (or to the sessions with no machine),
  and Group by gains Machine. The choice is applied by the server, so the
  cards, the Active, Completed and Archived tabs, the status cards, Load more,
  search, the per-owner headers, "Mark all as seen" and every count describe the
  same set, and a session arriving live is included or left out by the same
  rule. It is remembered per person, works in solo and in a team (and combines
  with Mine | Everyone and the Owner select), and stays out of the way until a
  second machine appears. A machine is the supervisor's host for a
  supervisor-launched session, otherwise the name its relay reported; that name
  is self-declared, so the filter is a view and nothing about access reads it.
  "Show all" over a machine's group, and an empty machine view that names the
  machine and offers the way back, are included.
- **`host=` on `GET /sessions` and `GET /sessions/stats`, `group_by=host`, and
  `hostFilter`.** `host=<name>` is an exact, case-sensitive machine name;
  `host=%1Funknown` selects sessions with no machine. Every list and stats
  answer says which filter it applied (`hostFilter`), and list rows carry
  `machine`. `group_by=host` counts each machine the way `group_by=owner`
  counts each owner. A bad value is `400 invalid_host`.
- **MCP: `host` and `no_host` on `list_sessions` and `get_stats`**, with the
  same echo check as `owner`: an answer that doesn't confirm the machine filter
  asked for is refused, so a server that predates it can't return every
  machine's sessions as one machine's.

- `group_by=host` lists at most 50 machines (the busiest, plus the sessions with
  no machine reported and every machine that has sessions and that a registered supervisor names, up to 200) and rolls the rest into `otherMachines` / `otherTotal`
  with `groupsTruncated`, so a key that invents machine names can't bloat every
  viewer's poll. A machine's count includes sessions that only claim that name.
- A chosen machine shows as active: the select is highlighted, a line by the
  stat cards says "Showing <machine> only" with how many are waiting on other
  machines, and "Show all machines" is one click away. Machine counts in the
  select follow the selected tab. Group by Machine shows a header for every
  machine from the first page on.

### Fixed

- **The session detail header no longer says "working" twice.** A working
  session read "working WORKING": a small amber chip driven by the raw
  `isWorking` flag, then the operational badge. The badge already counts that
  flag, so the chip is gone and the state is said once (it could also read
  "working" beside ARCHIVED when the flag was stale).
- **The git branch no longer runs on into the next line of output** (it read
  `feat/x\nYour`). A branch read from a `git status` or `git branch` response
  now ends at the end of its name, and `git branch`'s `* ` marker is found in an
  object response; array and nested content-block responses (and responses with
  both stdout and stderr) are read the same way. A branch already stored wrongly is replaced the next time
  the session runs a git command.
- **An unrecognised `fields` value on `GET /api/v1/sessions/:id` is now a 400**
  (`invalid_field`); it used to be ignored and the whole detail came back. Every
  value of a repeated `fields` is checked.
- **The status line's record of pushed names is private and holds no name.**
  `~/.agentpulse/cache/native-name-<id>` (what stops a name being pushed on every
  render) now stores a checksum of the name, not the name; it is removed when the
  relay says the session is excluded and while `AGENTPULSE_SKIP` is on, is 0600
  in a 0700 directory (an older, looser one is tightened whenever the script
  touches it), is never followed through a link, is written atomically, and is
  pruned after 30 days. Names printed to the terminal are stripped of
  terminal-acting characters (C1 controls, bidi and zero-width format
  characters); ordinary accents, CJK and emoji are unchanged.
- **The status line could show the first characters of the session id instead of
  the session's name on a long session.** It fetched the whole session detail
  (about 1.6 MB for a long session) on every render and gave up after one
  second. It now asks for the name only (`?fields=displayName`, about 60 bytes
  however long the session is), and the relay remembers the answer for five
  seconds. If a lookup does fail the line shows the short session id, as before.
  Measured on a scratch server with a 4,848-event session: the
  request went from 2.9 MB to 60 bytes, and over a simulated 10 Mbit/s link
  from 2.2 s to about 1 ms.
- **A single Ask message could make the server read every stored embedding
  vector into memory.** On an install with vector search enabled
  (`AGENTPULSE_VECTOR_SEARCH=true`, switched on in Settings) and a large
  `event_embeddings` table, an Ask turn read the whole table in one
  statement before it had decided what kind of question it was. One affected
  table held about 164,000 vectors of 4,096 dimensions, roughly 2.7 GB, which
  is enough to exhaust a container's memory and stall the event loop for
  seconds. The Telegram poller re-fetches an update it hasn't confirmed after
  a restart, so the same question was fetched again each time the server came
  back up.
  Installs without vector search, and Postgres installs (vector search is
  SQLite-only), were not affected. The semantic lookup now reads the table a
  few vectors at a time through an index, under a row and time budget and a
  CPU share (see Changed), and holds no memory in proportion to the table.
- **Semantic lookup runs only for free-form questions.** Turns that end at a
  gate or an intercept no longer embed the question or touch the vectors at all, and neither does
  a turn with sessions pinned to it. It runs once, when a question reaches the
  LLM answer.
- **A turn reads only the history it renders.** A Telegram thread is never
  archived and grows without bound; each turn now reads the newest 12 messages
  of its thread instead of all of them, and an opening turn that ends at a gate
  reads none. On Postgres the read now orders by `created_at` then `id`, so the
  window is deterministic; rows written in one transaction that share a
  `created_at` come back in `id` order, which is not insertion order.
- **The embeddings backfill no longer reads whole payloads into memory.** It
  used to select every pending event's `raw_payload` (a hook payload can be
  16 MiB) and parse it in JavaScript. It now walks an id cursor in windows of
  5,000 ids, reads only each pending event's id and `octet_length(raw_payload)`
  first, and extracts the text in SQL for the longest run of rows whose
  payloads add up to 4 MiB (at most 32 rows; a single larger row is taken
  alone), so no payload comes back to JavaScript. A payload over 4 MiB is not
  parsed; that event's `content` is embedded instead. An id window with
  nothing pending (retention leaves gaps) moves the cursor on, the run yields
  to the event loop after every batch, and a failed batch is retried from the
  same cursor. Text is cut to 3,000 characters by character, where it used to
  be cut by UTF-16 code unit.
- **Inline embedding checks the event type before it reads anything else.**
  `embedEvent` now reads the event's type and, only for an embeddable type, its
  text, in one statement, before it resolves an embedding adapter; most
  ingested events aren't embeddable and now cost one small read.
- **The vector scan skips a stored vector whose size doesn't match its
  dimension without reading it** (the size is checked in SQL), so a malformed
  or oversize blob is never copied into memory.
- **The scan's time budget is also checked after a pacing sleep**, so a scan
  that slept past its budget stops instead of running one more statement. A
  scan always runs at least one.
- **A Telegram question takes its Ask slot before a thread is created**, so a
  message refused as busy leaves no empty thread, and the slot is released
  before the reply is sent, so a slow Telegram call can't hold it. The typing
  indicator is no longer waited on.

### Changed

- Sessions pushed over the WebSocket now carry their `machine`, looked up
  concurrently with a short timeout and sent in order within each session, so a
  slow lookup never stalls anyone else's live feed.
- A session linked to a supervisor's launch is now on that supervisor's host,
  not on whatever name its relay reports: the host is filled in when the
  session is attached, and sessions an older server attached without one are
  repaired at boot. A launched session that showed its relay's name will show
  the supervisor's host.
- Supervisor host names are cleaned like reported names (and rows stored by an
  older server once at boot), so every machine the grouping lists can be
  selected. The sessions with no machine reported are called "No machine
  reported" everywhere; the session detail labels say "Machine" / "Reported
  machine".
- A dashboard card shows the machine the filter selects on: for a
  supervisor-launched session that is the supervisor's host, where it used to
  show the name the session reported.
- **Semantic matching covers the newest vectors, within a budget.** The Ask
  scan scores the newest 50,000 vectors of the active embedding model and
  stops there, or after 4 seconds, whichever comes first, and all scans in the
  process together use at most 30% of CPU, so a scan is paced rather than
  fast. The pacer counts CPU time (user plus system, never more than the
  chunk's wall time), not wall time: a read that waited on storage uses no CPU
  and is not slept off on top. In the `ask_vector_scan` log line `busyMs` is
  that CPU time. Events older than what the scan reached are still found by keyword
  search; they just don't contribute semantic matches. When a scan stops early
  the server logs `vector_scan_coverage_partial` once per boot. The budgets
  are set by `AGENTPULSE_VECTOR_SCAN_MAX_ROWS`, `AGENTPULSE_VECTOR_SCAN_MAX_MS`
  and `AGENTPULSE_VECTOR_SCAN_CPU_SHARE` (see Upgrade notes). The scan is exact
  cosine similarity, not approximate.
- **Ask turns are limited to two at a time.** The web and Telegram share the
  limit (`AGENTPULSE_ASK_MAX_CONCURRENT`, default 2). A caller that finds the
  slots taken waits in line (up to four waiting, first in first out) for at
  most 30 seconds; past that, or when the line is full, it is refused and
  nothing is saved:
  - `POST /api/v1/ai/ask` answers `503 {"error":"busy"}` with `Retry-After: 5`.
  - `POST /api/v1/ai/ask/stream` sends an `error` frame whose message is "Ask
    is busy right now. Try again in a few seconds." (the stream itself is
    already open, so the HTTP status is 200).
  - Telegram gets "I'm answering other questions right now. Please send that
    again in a minute." A question can wait up to 30 seconds for a slot first,
    and while the Telegram poller is waiting it handles no other update, so
    in polling mode later messages queue behind it.
  A caller that disconnects while waiting leaves the line at once; a turn that
  has started runs to completion.
- **Ask messages over 8,000 characters are refused.** The count is of the
  trimmed message in UTF-16 code units (JavaScript `String.length`). The web
  routes answer `400 {"error":"message_too_long","max":8000}` before anything
  is created; Telegram replies that the message is too long and to shorten it.
- **Oversize Ask request bodies get `413 {"error":"payload_too_large"}`.** The
  limit is 256 KiB on `POST /api/v1/ai/ask` and `/api/v1/ai/ask/stream`. A
  body that isn't valid JSON is `400 {"error":"invalid_body"}`.

### Security

- **Pinned `sessionIds` on the web Ask routes are validated.** On
  `POST /api/v1/ai/ask` and `/api/v1/ai/ask/stream`, `sessionIds` must be an
  array of at most 20 non-empty strings of at most 128 characters (absent or
  `null` means none), else `400 {"error":"invalid_session_ids","max":20}`. The
  check runs after the message cap and before the turn limiter and before any
  write.
- **A failed Ask turn no longer sends its error text to a chat or a web
  client.** A web Ask turn that throws answers `500 {"error":"ask_failed"}` (the stream
  sends a fixed "Couldn't answer that right now. Try again in a moment."
  error frame), and a Telegram chat gets a fixed "Sorry, I couldn't answer
  that just now. Please try again in a moment." The detail goes to the server
  log (`ask_turn_failed`, `telegram_ask_failed`). A mistake the caller can fix
  (an empty message, a thread that belongs to another origin) is
  `400 {"error":"invalid_request","message":...}` with a message that is safe to
  show. This covers a turn that throws, and the busy and too-long replies. It
  is not a promise about every reply the Ask handlers compose: see Known
  limitations for the launch set-up replies and the inline provider error,
  which still include an underlying error message.
- **The Telegram webhook checks its secret in constant time, then caps the
  body.** The order is: bot token present (else `404`), secret (else `401`),
  body limit of 1 MiB (else `413 {"error":"payload_too_large"}`), then parse, so
  an unauthenticated caller's body is never read. Malformed JSON is still
  acknowledged with `200` and dropped.

### Upgrade notes

- **To get the status-line fix, re-run the installer on each machine that has
  the relay**, after upgrading the server: `curl -sSL https://<your-server>/setup-relay.sh | bash`
  (it asks for the key on the terminal, or use `AGENTPULSE_KEY`). It replaces
  `~/.agentpulse/relay.ts` and `~/.claude/statusline-agentpulse.sh` and restarts
  the relay. A hand-copied status line needs `cp scripts/statusline.sh
  ~/.claude/statusline-agentpulse.sh` again. Every mix works in the meantime:
  a new status line against an older relay or server still shows the name (an
  older server answers the whole detail, as before, so the fix needs the
  upgraded server); an older status line against the new server is unchanged.
  `GET /api/v1/health`'s `clients.statusline` / `clients.relay` checksums and
  the relay's `drift` field tell a machine it is behind.
- **SQLite: a new index is built on `event_embeddings` at first boot.**
  `idx_event_embeddings_model_dim_event` on `(model, dim, event_id)` serves the
  bounded scan, and the scan names it (`INDEXED BY`), so without it a scan
  fails and logs `ask_vector_scan_error` rather than falling back to a table
  scan. It is created with `CREATE INDEX IF NOT EXISTS` in both boot paths:
  Drizzle migration `drizzle/sqlite/0010_event_embeddings_scan_index.sql` (fresh
  installs, and `AGENTPULSE_LEGACY_INIT=false`) and, for an existing install on
  the legacy init path, the additive list in `src/server/db/client.ts`, which
  adds it only when `AGENTPULSE_VECTOR_SEARCH=true` (without that flag the
  table doesn't exist there). The index build runs during boot and the server
  does not serve until it finishes. What is known: on a warm table of about
  164,000 rows it took about 100 ms in the builder's measurement. What is not:
  how long it takes with the table's pages cold on a slow volume, which was not
  measured. Postgres installs are unaffected: vector search is SQLite-only, so
  there is no Postgres counterpart and no migration there.
- **New environment variables** (all optional; an out-of-range number is
  clamped into range, and a value that isn't a number falls back to the
  default):

  | Variable | Default | Range | What it does |
  |---|---|---|---|
  | `AGENTPULSE_VECTOR_SCAN_MAX_ROWS` | `50000` | 1,000 to 5,000,000 | Most vectors one scan reads. |
  | `AGENTPULSE_VECTOR_SCAN_MAX_MS` | `4000` | 250 to 60,000 | Longest one scan runs, in milliseconds, including time spent paced. |
  | `AGENTPULSE_VECTOR_SCAN_CPU_SHARE` | `0.3` | 0.05 to 1 | Share of CPU all concurrent scans together may use; `1` turns pacing off. |
  | `AGENTPULSE_ASK_MAX_CONCURRENT` | `2` | 1 to 8 | Ask turns that may run at once, web and Telegram together, per process. |

  Raise the row or time budget if you want semantic matches from further back
  and can spare the time on each free-form question; lower them (or the CPU
  share) on a small host. With the default CPU share the time budget, not the
  row budget, is usually what stops a scan on slower hardware.
- **Turning semantic search off without a redeploy.** Settings → AI → Vector
  search has an Enabled toggle (the `vectorSearch.enabled` setting), or call
  `PUT /api/v1/ai/vector-search/status` with `{"enabled":false}`. The setting
  is read through a short-lived cache that a write invalidates, so no restart
  is needed; embeddings already stored stay in place. Unsetting
  `AGENTPULSE_VECTOR_SEARCH` turns the feature off at the next boot (the table
  is left in place).
- **Memory.** The scan no longer needs memory proportional to the table: it
  holds a few vectors at a time, and the builder's measurements on synthetic
  4,096-dimension data stayed near 100 MiB over a large table. The scan window
  is still read through the operating system's page cache, which a container's
  memory accounting can include, so we can't say what limit is sufficient for
  your table. Watch the container's memory after the first free-form questions
  and size from that.
- **The backfill needs SQLite with `octet_length()`** (SQLite 3.43 or later).
  The code doesn't check the SQLite version. On an older one the backfill
  stops and records the error (`progress.error` in
  `GET /api/v1/ai/vector-search/status`, and a `[embeddings] backfill failed`
  warning in the log), and the inline embed's statement fails too, with
  nothing catching it at its call site. Whether the SQLite your build bundles is
  new enough is not something this repository states; check it (`SELECT
  sqlite_version()`) if you build your own image.
- **Watching the backfill.** `GET /api/v1/ai/vector-search/status` returns
  `progress` (`total`, `embedded`, `pending`, `model`, `running`, `startedAt`,
  `finishedAt`, `error`); it needs the `manage` scope for an API key. The server
  also logs `embedding_backfill_batch_started` (`cursor`, `rows`,
  `payloadBytes`) and `embedding_backfill_batch` (`cursor`, `embedded`,
  `skipped`, `ms`) per batch. `POST /api/v1/ai/vector-search/rebuild` starts a
  run.
- **A manual benchmark** is in `scripts/bench-vector-scan.ts`; it is never run
  in CI. It builds or reuses a synthetic SQLite database and reports the longest
  event-loop stall, wall time and peak memory of a scan, and hook latency while
  scans run, for example
  `bun scripts/bench-vector-scan.ts --db /tmp/bench.db --rows 60000 --dim 4096 --mode all`.
  Its `old` mode replays the pre-fix read and needs about 1.6 GiB of RAM at that
  size; run it only on a machine that can spare that.
- No other migration. The new web and the new server go together: a web client asking
  an older server for a machine refuses the answer rather than showing every
  machine's sessions under one machine's name.

### Known limitations

No dates or promises attach to any of these.

- The Telegram poller still re-fetches an update it hasn't confirmed after a
  restart. A message that crashes the server for some reason other than the
  vector read would be fetched again on each restart until it is confirmed.
- A slow or hung model, embedding or Telegram call delays the Telegram
  messages behind it in polling mode, because updates are handled one at a
  time. Calls to the Telegram API have no timeout.
- A Telegram question can wait up to 30 seconds for an Ask slot. If none comes
  free it gets the busy reply. In webhook mode the webhook request is held open
  for that wait and is then answered `200` after the busy reply is sent.
- The Ask limit is per process: with more than one replica each has its own
  slots. There is no per-user fairness: one chat or browser tab can take every
  slot and fill the waiting line.
- Semantic matching covers only the newest vectors, within the row and time
  budgets (by default 50,000 vectors or 4 seconds, at 30% CPU). Older events
  are found by keyword search only. A scan that stops on a budget logs
  `vector_scan_coverage_partial` once per boot.
- After an embedding-model change, events that have no embeddable text keep a
  placeholder row for the old model, so the backfill examines them again each
  time it runs. This is harmless (they are skipped again) and predates this
  release.
- The dashboard's inline error on a failed assistant message
  (`assistantMessage.errorMessage`, and the streaming error event for a
  provider failure) shows the model provider's error text, by design, so the
  person using Ask can see why the provider call failed. Treat it as visible to
  anyone who can read the thread.
- Some launch set-up failures still put the underlying error message in the
  reply. When Ask can't pick a scratch workspace path or prepare a clone for a
  launch (an error other than a path-validation failure, which has fixed
  wording), the reply reads "Couldn't scaffold a workspace: <error>" or
  "Couldn't prepare the clone: <error>". It goes to the Telegram chat or the
  web client as the assistant's reply and is stored in the thread.
- In Telegram, the project-choice prompt arrives twice. When a launch request
  names no project, the numbered list of projects is sent to the chat once
  directly and once more as the turn's reply. The web shows it once.
- The scan and limiter counters aren't on `/health` or the diagnostics
  endpoint yet; the log lines are the way to see them: `ask_vector_scan_started`,
  `ask_vector_scan`, `ask_vector_scan_error`, `vector_scan_coverage_partial`,
  `ask_turn_started`, `ask_turn_path`, `ask_turn_done`, and `ask_turn_failed` or
  `telegram_ask_failed` for a failed turn. A caller refused as busy has no log
  line.

## [0.7.1] — 2026-10-03

Ideas from a fork by @flexi767 (https://github.com/flexi767/agentpulse); re-implemented here.

### Added

- **Resumed Codex sessions are followed.** The supervisor's Codex observer now
  picks up a rollout file that was written to recently wherever it sits under
  `~/.codex/sessions`, so a session resumed from an older date directory is
  tracked instead of silently ignored. A long-dormant session that wakes up is
  discovered within about ten minutes. A resumed file seen for the first time
  is followed from its first line written in the last 15 minutes, not replayed
  from the start; if no recent timestamp is found it is followed from its end.
  The exclude rules are applied before anything is posted.
  `AGENTPULSE_CODEX_RESUME_WINDOW_HOURS` (default 24, `0` turns it off) sets how
  recently a file must have been written.
- **The Codex observer replays in bounded passes.** Each scan reads at most
  1 MiB and 500 lines per file and carries on from where it stopped on the next
  scan, and a scan never overlaps the one before it, so a large or long backlog
  can no longer stall the supervisor.
- **Codex hook setup merges into an existing `hooks.json`.** The setup scripts
  add AgentPulse's hooks alongside the ones already there instead of replacing
  the file, and refuse to touch a file they cannot reproduce exactly. On
  Windows the merge needs PowerShell 7.2 or later; on Windows PowerShell 5.1 an
  existing file is left alone and the installer says so. The Windows path has
  never been run on Windows.
- **Which machine a session runs on, for observed sessions too.** The relay and
  the supervisor's Codex observer now name their machine in an
  `X-AgentPulse-Host` header on the hooks they forward, and the server keeps it
  on the session (`reportedHost`, a new nullable column; two migrations). The
  session detail header and dashboard cards show it as "on <machine>", and the
  Overview labels it "Reported host". It is display only and self-declared, so
  nothing treats it as proof and no permission check reads it; a
  supervisor-launched session still shows its supervisor's host. Direct-mode
  hooks send nothing and show no host.

### Upgrade notes

- Migrations run at boot and only add one nullable column (`sessions.reported_host`; SQLite 0009, Postgres 0010).
- Re-run the relay setup on each machine to get the relay that reports its machine name. Codex hooks are merged into an existing `~/.codex/hooks.json`; Codex may ask you to re-approve them.

## [0.7.0] — 2026-10-03

### Added

- **Team mode and user ownership (AGEN-64).** An install now runs in one of
  two modes. Solo, the default, behaves as before. Team mode (switched in
  Settings → Team by an admin, or fixed with `AGENTPULSE_MODE`) records who
  owns each session, API key and host, adds admins and members, and checks
  the owner or an admin before a session is deleted, archived, renamed,
  pinned or its notes edited, before a key is revoked, and before a host is
  rotated or revoked. A session's owner is whoever's API key first reported
  it (the first write wins); a launched session is owned by whoever
  launched it. Team mode is attribution, not privacy: every signed-in
  member still sees every session, can prompt, stop or retry any managed
  session, and can launch on any host. New: `GET /instance`,
  `PUT /instance/mode`, `GET/POST/PATCH /users` and the disable, enable and
  reset-password routes, `GET /users/directory` (readable by `observe`
  keys), `PATCH /sessions/:id/owner`, `PATCH /api-keys/:id`,
  `PATCH /admin/supervisors/:id`, and an `owner` filter on
  `GET /sessions` and `GET /sessions/stats`. The dashboard gains
  Mine | Everyone, an Owner select, Group by (Project, User, Agent), owner
  chips, and server-counted tab badges. SSO users get an account on first
  sign-in; `AGENTPULSE_ADMIN_SSO_SUBJECTS` lists admin uids. New
  variables: `AGENTPULSE_MODE`, `AGENTPULSE_ADMIN_SSO_SUBJECTS`,
  `AGENTPULSE_SESSION_CREATE_LIMIT` (team mode: 120 new sessions a minute
  per person or ownerless key). With `AGENTPULSE_MODE=team` set in the
  environment, existing API keys with no owner and manage scope act as
  members until an admin keeps or assigns them, so automation using one for
  settings or key management gets `403 admin_required`. After switching,
  every existing host needs an owner (or its key kept as a service key), or
  hook events for dashboard-launched sessions from it are ignored.
  Offboarding means disabling the person in AgentPulse; removing them at
  the identity provider is not enough. See the README's "Teams" section and
  `deploy/k8s/RUNBOOK-secrets-rotation.md`. Migration: Postgres `0007` /
  SQLite `0006`.

- **Exclude rule: keep chosen directories out of AgentPulse (AGEN-63).**
  `~/.agentpulse/exclude` lists directories (one absolute path per line)
  whose sessions are never reported, checked on the user's own machine
  before anything is sent. Codex and Copilot hook commands, the relay and
  the supervisor apply it; an invalid rules file fails closed for each of
  them. `AGENTPULSE_SKIP=1` skips one run (Claude Code's hooks forward it as
  an `X-AgentPulse-Skip` header, which the server drops after
  authenticating). `agentpulse exclude add|list|check` manage and verify
  the rules; the Setup page has an "Exclude directories" card; the
  statusline, a marker file and the Hosts page say when rules are invalid.
  The server never learns what is excluded, only a host's invalid flag
  (`excludeRulesState` on hosts, migration Postgres `0009` / SQLite
  `0008`). Claude Code posting straight to the server does not apply path
  rules. Re-run setup for Codex: it asks you to re-approve the changed hook
  command. Windows (PowerShell) support is written but has not been
  executed on Windows. An older relay or supervisor ignores the rules.

- **Operational session state: WAITING / WORKING / IDLE / ERROR (AGEN).**
  Original feature contributed by [@Pawel0c0l](https://github.com/Pawel0c0l)
  — thank you! Sessions now carry two acknowledgement timestamps
  (`lastAgentTurnCompletedAt`, stamped on Stop; `lastUserAcknowledgedAt`,
  stamped on UserPromptSubmit and on acknowledging) and a derived
  `operationalStatus`, computed identically on the server and in the
  dashboard by the shared classifier in `src/shared/session-state.ts`. The
  dashboard shows four status cards (a single-select filter), and
  `GET /sessions/stats` carries the same four counts so they're correct
  beyond one page. A session you haven't looked at since the agent
  finished shows WAITING; opening it, or using the new "mark as seen"
  controls (per-card, or "mark all waiting as seen"), clears it. A failed
  session shows ERROR until acknowledged, at which point it's dismissed as
  completed. `POST /sessions/:id/acknowledge` is the new endpoint behind
  "mark as seen"; it only counts for the session's owner (or anyone, on an
  unowned session or with auth disabled).

- **Split-SQLite-database detection (hosts-visibility fix).** `GET
  /api/v1/health` now reports `instance: { dbFingerprint, dialect }` — a
  short, non-reversible fingerprint of the backing database (first 12 hex
  chars of a salted sha256 of the existing `installation_id`; never the raw
  id, and derived with a different salt than telemetry.ts sends, so it
  can't be correlated against a telemetry ping). On Postgres every replica
  shares one database, so this is always a single stable value — correct
  by construction. On SQLite, running more than one server instance (each
  gets its own independent local database file; SQLite is single-instance
  only — see CLAUDE.md "Single-replica constraint") produces more than one
  fingerprint. The dashboard now polls `/health` on load and every ~60s,
  tracks distinct fingerprints seen in the current browser session, and
  shows a persistent warning banner when it detects alternation between
  two or more (tolerating a single clean transition, e.g. a server
  restart). The server also logs a best-effort, heuristic warning once at
  boot when it detects SQLite running under an orchestrator that commonly
  scales to >1 replica (`ECS_CONTAINER_METADATA_URI`/`_V4` or
  `KUBERNETES_SERVICE_HOST` set). See the README "A host registered but
  doesn't appear on the Hosts page" troubleshooting entry and
  `deploy/k8s/README.md`'s "Detecting a split SQLite deployment" section.

- **Event retention enforcement (AGEN-24).** The `eventsRetentionDays`
  setting (Settings → Session Configuration → Event Retention) is now
  enforced by a periodic background pass (hourly by default; override with
  `AGENTPULSE_RETENTION_INTERVAL_MS`, clamped to [60s, 24h] — an
  out-of-range or non-integer value falls back to the 1-hour default with a
  warning) that deletes `events` rows older than the configured cutoff in
  bounded batches of 1,000 rows, yielding between batches so ingest is
  never blocked. **Off by default**: the setting has always existed but
  was never enforced before this release, so an upgrade does not start
  deleting anything — retention only runs once an operator explicitly sets
  `eventsRetentionDays` to a positive number of days (unset, `0`, or
  negative all mean disabled). The Settings UI field was changed from a
  misleading always-30 placeholder to a real 0-means-disabled value, and no
  longer writes on an unmodified blur. A new index,
  `idx_events_created_at_id` on `events (created_at, id)` (migration 0005),
  backs the batch-select query. Deleting from `events` fires the existing
  SQLite FTS/embeddings delete triggers, so `search_events_fts` and
  `event_embeddings` stay consistent automatically; the session row and its
  denormalized state (including `metadata.permissionWait`) are never
  touched by a retention pass. On Postgres (multi-replica capable), EACH
  BATCH runs in its own short transaction, re-acquiring a non-blocking
  `pg_try_advisory_xact_lock`; if the lock isn't held, the pass stops and
  is reported as skipped. SQLite deployments (single-replica) run
  unguarded. Every Postgres connection this app opens (main pool and
  migration client) now pins `connection: { TimeZone: "UTC" }`
  (`db/client.ts`'s `PG_CONNECTION_OPTIONS`) — `created_at` is TEXT
  rendered in the connection's `TimeZone` GUC, and the retention cutoff
  comparison is a lexicographic UTC string compare, so an unpinned
  connection on a non-UTC-default Postgres server could judge rows as
  older than they are by the server's offset (in the worst case, a row
  written moments ago could look older than a tight cutoff). **Upgrade
  note**: this pin only affects new connections going forward — if your
  Postgres server's default timezone was not UTC before upgrading, rows
  already written keep their local-time-with-offset text; see
  `deploy/k8s/README.md`'s "Event retention (AGEN-24)" section for the
  precise boundary condition this leaves. After a SQLite pass that deleted
  rows, `PRAGMA incremental_vacuum` runs automatically if the database was
  created with `auto_vacuum = INCREMENTAL`; existing installs
  (`auto_vacuum = NONE`) need a one-time manual `VACUUM` during a
  maintenance window to reclaim space — see `deploy/k8s/README.md`.
  `GET /api/v1/health` now includes a `retention` field with the last
  pass's `rowsDeleted`/`durationMs`/`disabled`, a separate `lastSkip` field
  for the most recent skipped pass, and the next scheduled tick.

### Changed

- **Counts follow the scratch toggle.** "Show scratch workspaces" now
  applies to every number on the dashboard (status cards, tab badges,
  totals), not only the grid; while it is off, how many scratch sessions
  are left out is shown beside it. This applies to solo installs too.
- **The Idle tab is gone.** Idle sessions are listed under Active, and
  the Idle status card filters to them. The tabs are Active, Completed,
  Archived and All (All leaves archived sessions out, which it now says).
- **Accounts an admin creates must change their password at first
  sign-in.** The password the admin hands over is temporary: until the
  person replaces it, their API keys get `403 password_change_required`
  on every route except hook ingestion, which keeps accepting events. This
  applies on solo installs too.
- **Signup is stricter.** Creating an account through `/auth/signup`
  refuses a request from a foreign `Origin`, and once any user exists it
  needs a signed-in human admin (an API key can't).
- **Open dashboard tabs are kept per person.** On upgrade, the tabs the
  browser had open move into the first person who signs in (and stay with
  a solo install that signs in); after that each person gets their own.
- **Channel management is admin-only in team mode, enforced by the server.**
  Creating, deleting, configuring and testing a notification channel, and
  the Telegram bot setup, return `403 admin_required` for a member; the
  Team and Settings pages already hid them. Solo is unchanged.
- **Enrolling a host in team mode needs someone to own it.** A key with no
  owner that isn't kept as an admin service key gets `403 admin_required`
  from `POST /admin/supervisors/enroll`. Solo is unchanged.
- **Malformed request bodies answer 400.** `PUT /sessions/:id/pin`,
  `/archive`, `/notes`, `/rename` and `/claude-md` now return
  `400 { error: "invalid_body" }` for a body that isn't a JSON object with
  the right field types. Before, some answered 500, and some changed data
  silently: a notes body without `notes` wiped the notes, and
  `"archived": "no"` archived the session. `GET /sessions/:id/timeline`
  now validates `limit` and `offset` (400 `invalid_limit` /
  `invalid_offset`).
- **Live updates with authentication off.** With `DISABLE_AUTH=true`, the
  WebSocket accepts a connection only when the request's host is a
  loopback address or one named by `PUBLIC_URL`. Reach such an install on
  another address and set `PUBLIC_URL`, or the dashboard polls instead.
- **A launch refusal for a trusted-roots violation is generic while an
  exclude file exists.** The supervisor's `path_outside_trusted_roots`
  error no longer names the path or the reason, so a refusal doesn't reveal
  whether a directory is excluded. The host's own log has the detail.
  Hosts with no exclude file keep the old message.
- **Postgres migrations `0007` and `0009`.** `0007` (user ownership) adds
  15 nullable or defaulted columns, plus `idx_sessions_owner_last_activity`,
  `idx_api_keys_owner` and a unique `idx_users_provider_subject`. None is
  built `CONCURRENTLY`: the sessions index takes a `SHARE` lock, so hook
  writes wait while it builds. On a large table, pre-create it first with
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS`; the migration then skips it.
  `0009` adds the nullable `supervisors.exclude_rules_state`. Both run in
  band under the advisory lock; see `deploy/overlays/postgres/README.md`.

- **Postgres event/session search is now index-backed (AGEN-27).** Migration
  `0006` adds `pg_trgm` GIN indexes covering every column/expression
  `PostgresSearchBackend`'s `ILIKE '%term%'` queries already OR together —
  match semantics are unchanged (still the same OR-across-columns ILIKE);
  searches that previously did a sequential scan of the whole `events`
  table are now served from the index when pg_trgm is available. The
  `event_type IN (...)` restriction is rendered as literal SQL text (a
  hardcoded, compile-time-known list, never user input) rather than bound
  parameters — a bound list is opaque to Postgres's planner once it plans
  generically, which can silently drop all six events indexes in favor of
  a sequential scan. `searchSessions` runs with server-side prepared
  statements explicitly disabled (postgres-js per-query `prepare: false`,
  global client config untouched), so every execution sees the real bound
  values on every plan.

  `searchEvents` needed more: an earlier revision fenced the filter in a
  `MATERIALIZED` CTE, which forces Postgres to fully materialize every
  matching row before `LIMIT` — correct for a rare term, but a common one
  (~50% selectivity) regressed 0.18ms -> 1.8s at 1M rows (10,000x+, ~50MB
  of temp spilled per query) by defeating early-`LIMIT` short-circuiting;
  removing the fence (disabling prepare instead, same as `searchSessions`)
  fixed that. But further investigation (EXPLAIN ANALYZE against a
  worst-case fixture — a genuinely *unique* match at the very end of scan
  order, not a spread-out one) found the planner never picks the trigram
  index plan for this query shape at any selectivity: a rare/unique term
  degrades toward a near-full-table scan instead, measured 892-926ms at 1M
  rows and worse as `events` grows — a Postgres cost-misestimation for
  opaque `ILIKE` patterns, not a missing index (forcing the planner off
  the ordering index on the same data proved the trigram plan is
  available for a rare/unique term). `searchEvents` now runs an adaptive
  two-plan strategy: Plan A is the unprepared query inside a transaction
  with a 150ms `statement_timeout`; if canceled (SQLSTATE 57014), Plan B
  re-runs the identical query in a fresh transaction with
  `enable_indexscan`/`enable_indexonlyscan` off, forcing the trigram path,
  with a generous 10s timeout. Plan B's own cost scales with the size of
  the matched set, not just table size (~400ms measured at 500,000
  clustered matches) but stays bounded by the query's top-N heapsort
  rather than degrading further. Both `SET LOCAL`s are transaction-scoped
  and never leak onto a pooled connection. Pagination is identical either
  way (same `ORDER BY`/`LIMIT`/`OFFSET`, enforced by Postgres regardless
  of physical plan). The events-side
  indexes are partial (`WHERE event_type IN (...)`), restricted to the
  same event types SQLite's FTS5 indexes (`FTS_INDEXED_EVENT_TYPES`), so
  the two dialects search the same population. `pg_trgm` requires `CREATE
  EXTENSION`, which some managed Postgres providers restrict — the
  migration feature-detects this and degrades to a `WARNING` plus the
  existing sequential-scan path when the extension can't be installed,
  and separately when an index build fails partway through — neither
  aborts the migration or blocks boot. On an existing install with
  `events` already over 100,000 rows (an ANALYZE-maintained estimate; a
  never-analyzed table's -1 "unknown" sentinel is treated the same as
  "too large" and skips, fail-safe, rather than the -1 accidentally
  passing the size check and locking for the full build), the automatic
  build is skipped to avoid a multi-second `SHARE` lock on
  `sessions`/`events` at boot; `GET /api/v1/health`'s new `searchIndexes:
  { present, missing[] }` field (checked once at boot, and not fooled by
  an index Postgres marked `INVALID` after a failed `CONCURRENTLY` build)
  reports whether the trigram indexes are actually in place, alongside a
  startup log line when they're not. See `deploy/k8s/README.md`'s
  "Upgrading to migration 0006" section for the `CREATE INDEX
  CONCURRENTLY` out-of-band path (including the index-size note —
  roughly 55-112% of the `events` heap, per percy's measurements — and a
  reminder to run `ANALYZE events;` after any bulk import or restore).

### Fixed

- **A refused admin action could roll back hook writes (SQLite).** The
  admin lock on SQLite is an open transaction on the one shared
  connection, and a hook write that landed inside it was lost with it when
  the action was refused (last admin, undecided key at the mode switch,
  disabled owner). A locked body now cannot be interleaved with: the lock
  waits a turn before it starts, its body only awaits database calls, and a
  body that yields fails tests and logs `admin_lock_body_yielded`.
- **An open tab learns about role and mode changes made elsewhere.** The
  dashboard re-checks who you are after a refusal that names your role or
  ownership, when the tab comes back to the front and when the live
  connection reconnects, at most once every few seconds. A different
  person signed in from another tab resets the page; a changed role or
  mode updates it.
- **The dashboard returns to Everyone when the instance goes back to
  solo.** Before, it stayed on Mine with no switch to change it.
- **A solo install whose sessions are all scratch keeps its dashboard.**
  The first-run screen shows only when there are no sessions at all.
- **A first load that only `/auth/me` fails** shows the "Can't reach the
  server" notice and keeps retrying, instead of staying on the loading
  screen.
- **Search results name the owner** of a session hit (`ownerUserId`,
  `ownerKind`), on both search backends.
- **A healthy host's heartbeat no longer writes the exclude flag.**
- **Smaller team-mode fixes in the dashboard.** Change-owner dialogs list a
  disabled current owner ("name (disabled)") and keep Save off until the
  owner changes; the Team list and the owner chips use the same initials; a
  session you don't own shows its notes as text, with the reason and no
  editor; group-by-User headers show an owner's working and waiting counts
  only on the Active tab (otherwise they're counted from the cards shown);
  the Setup page's Codex check asks for your own sessions in team mode; a
  search no longer makes the list refetch on every count refresh; Try again
  after a partly failed "Existing items" step doesn't resend what already
  went through; switching back to solo offers Try again if the people list
  fails to load; session-page pills and the Stop and Dismiss error buttons
  reach 4.5:1 contrast in the light theme; the first-run link to the
  exclude card scrolls clear of the header and focuses its heading; the
  Hosts notice for an invalid exclude file says to run
  `agentpulse exclude check` on that machine.

- **Installation id minted twice on a fresh database.** Concurrent first
  requests each created an id and the last write won, so a new install
  briefly reported two database fingerprints and the dashboard raised its
  split-database warning. The id is now minted once.
- **The stale-session sweep now tells open dashboards.** Sessions the sweep
  idled or completed used to change in the database without a live update,
  so lists and count badges disagreed until a reload. Each changed session
  is now broadcast.

- **Hosts page silently rendered an empty list when the list request
  failed (hosts-visibility fix).** `GET /api/v1/admin/supervisors` failing
  (an expired session, an under-scoped API key, a network error) used to
  render identically to a server with zero registered hosts — a
  registered-but-invisible host went unnoticed because the page never
  distinguished "no hosts" from "couldn't check." The Hosts page now shows
  a distinct error state with the status code and server message when
  available (e.g. "Couldn't load hosts: 403 insufficient_scope") and a
  Retry button; this takes priority over any stale supervisor list still
  on screen. The enrollment/revoke/rotate actions on the same page now
  surface the same status-code detail instead of a generic "Failed to
  ..." message.

- **Test suite could write to the developer's real home directory.** A
  test run previously wrote a `supervisor.json`, appended to `.zshrc`, and
  created `~/.agentpulse/env` in a real developer home instead of a
  sandboxed temp directory. Root cause was two Bun-specific gaps beyond
  each test's own `process.env.HOME` override: Bun's `os.homedir()`
  doesn't track a `process.env.HOME`/`USERPROFILE` mutation made after the
  process starts (Node's does), and `Bun.spawn`/`Bun.spawnSync` default to
  a snapshot of the process's own OS-level startup environment when `env`
  is omitted, not a live read of `process.env` — a subprocess spawned with
  no explicit `env` (e.g. `src/supervisor/config.ts`'s
  `captureExecutableVersion`, which shells out to the real
  `claude`/`codex` CLI when a config under test leaves those commands
  unset) silently used the developer's real environment regardless of any
  in-test override. `bunfig.toml`'s `[test] preload`
  (`src/server/db/test-env-defaults.ts`) now redirects
  `HOME`/`USERPROFILE`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`CODEX_HOME`/`CLAUDE_CONFIG_DIR`
  to a fresh per-process temp directory before any test file's own imports
  run, and patches both `node:os`'s `homedir()` and `Bun.spawn`'s/
  `Bun.spawnSync`'s default `env` to match — closing the gap structurally
  for every test file rather than depending on each one remembering its
  own override. `src/server/db/test-home-sandbox.test.ts` guards both
  findings; `src/supervisor/config.test.ts`'s executable-capability tests
  were also hardened to pin `claudeCommand`/`codexCommand` to
  guaranteed-nonexistent paths so they never shell out to a real installed
  CLI in the first place. See `TESTING.md`.

- **Backup sidecar livelock under concurrent writes (AGEN-54).**
  `deploy/k8s/scripts/run-backup.sh` used sqlite3's `.backup` command, which
  restarts its page copy whenever a WAL checkpoint lands mid-copy — under
  sustained write load it can livelock indefinitely instead of finishing (one
  production run stalled at a fixed offset for 20+ minutes; backup history
  showed 12-15h completions). The script now snapshots with `VACUUM INTO`
  (a single bounded read transaction, read-only-safe against the live DB),
  verifies the output with `PRAGMA integrity_check` before promoting it, and
  checks free space up front. Naming, compression, retention
  (`scripts/retention.sh`), and logging are unchanged.
  Follow-up hardening from review: a signal trap now removes the in-flight
  `.tmp` file on SIGINT/SIGTERM, and a startup sweep clears any `.tmp` older
  than 60 minutes left behind by an untrappable SIGKILL; the promotion
  rename failure is now handled explicitly (exit 7) instead of falling
  through to an unhandled `set -e` exit; a checksum failure is now
  non-fatal, matching the existing row-count check; the VACUUM INTO
  connection sets `busy_timeout=5000`; and the sidecar logs its sqlite3
  version at the start of every run.

### Security

- **Launch-correlation squatting.** A `manage`-scoped caller (REST `POST
  /api/v1/launches` or MCP `launch_agent`) could previously set a launch's
  correlation id to an existing or guessed-future session id. On that
  session's next `SessionStart` event, the session would be silently
  attached to the attacker's launch instead of its real one, handing the
  attacker's supervisor ownership of record — making the session's queued
  prompt/stop control actions claimable by the attacker's supervisor
  instead of the legitimate one. The server now always mints the
  correlation id itself (`createValidatedLaunchRequest`) and ignores any
  caller-supplied value; the no-supervisor hook-path correlation resolver
  additionally refuses to attach a pending launch to a session that's
  already managed under a different launch, or that already existed
  before the launch was created; and `queuePromptAction`/
  `queueStopAction`/`retryLaunchForSession` now assert the resolved
  launch's claimant matches the session's actual owner of record before
  trusting its data or routing a new action to it. No legitimate launch
  flow (template launch, retry, AI-initiated launch, MCP's
  `preview_template` → `launch_agent` pass-through) ever depended on a
  caller-chosen correlation id being honored. The resolver's chronology
  comparison normalizes both sides to an instant (`parseDbTimestamp`)
  rather than comparing the stored strings directly, since a raw string
  comparison can silently flip the wrong way between the SQLite and
  Postgres default timestamp formats.
- **Supervisor and installer secret files are now written 0600, not 0644
  (AGEN-21).** `~/.agentpulse/supervisor.json` (the supervisor credential /
  enrollment token), `~/.agentpulse/.env.local` /
  `<install-dir>/.env.local` (`AGENTPULSE_INITIAL_API_KEY`) were written
  with the OS-default create mode under a typical umask — world-readable,
  any local user could read the credential and act as that supervisor.
  `saveSupervisorConfig` (`src/supervisor/config.ts`) and both local
  installers (`scripts/install-local.sh`, `scripts/install-local.ps1`) now
  write through the same no-follow, 0600 primitive already used for
  `hook-auth-header` (`src/shared/private-file.ts`'s
  `writePrivateFileSyncNoFollow` in TS; `ap_write_private_no_follow` in
  bash; `Write-ApPrivateFile`/`Write-ApPrivateJsonFile` — ACL-narrowed to
  the current user — in PowerShell), refusing rather than following a
  symlink at the destination. Existing installs are self-healed: the
  supervisor now tightens an over-permissive `supervisor.json` to 0600 on
  startup (logging once), refusing — not chmod'ing — if the path is a
  symlink. Both no-follow write helpers were themselves hardened against a
  predictable temp-file name (`ap_write_private_no_follow`/
  `ap_write_no_follow` now use `mktemp`'s unguessable `XXXXXX` suffix
  rather than a guessable `.$$.tmp`), `tightenPrivateFilePermissionsSync`
  refuses a hard-linked path, and the supervisor's startup permission fix
  never crashes the process if it loses its internal TOCTOU race.
- **API key exposure in installer commands and config files (AGEN-49,
  reviewed by xander).** v0.6.0 moved the key out of shell rc files into
  `~/.agentpulse/env` (mode `0600`) and added `AGENTPULSE_KEY` env-var
  support, but several residual exposure paths remained:
  - The dashboard's default local-install command, both README install
    snippets, `install-local.sh`'s printed fallback instructions, and
    SetupPage's per-agent auth-step commands (claude_code, codex_cli,
    copilot_cli — POSIX side) all passed the key as `--key ap_...` or
    embedded it literally in copy-paste text, landing in `ps` and/or shell
    history. All now read the key at a hidden terminal prompt instead:
    POSIX `printf 'AgentPulse API key: '; read -rs VAR; echo` (not
    `read -rsp` — `-p` means "coprocess" in zsh, macOS's default shell, so
    a pasted `-rsp` silently misbehaves there), guarded by
    `[ -n "$VAR" ] &&` so a blank answer skips the install instead of
    running curl unauthenticated. codex_cli/copilot_cli's PowerShell
    variant now reads the key via `Read-Host -AsSecureString` +
    `SecureStringToBSTR`/`PtrToStringBSTR`/`ZeroFreeBSTR` and adds the
    hard-link check `New-ApHookAuthHeaderFile` already has but this
    displayed snippet didn't. Documented as a trade-off for scripted/
    non-interactive installs, which can still set `$AGENTPULSE_KEY`
    beforehand (visible in shell history).
  - Added execution tests that actually run the rendered onboarding
    command and the setup-steps POSIX snippets under every shell present
    (bash, zsh, sh), feeding the key on stdin and using a stub `curl` —
    catching the zsh `read -rsp` regression a text-pattern check alone
    would have missed.
  - **Claude Code's silent-401 trade-off, resolved deliberately.** Claude
    Code's native HTTP hook expands `$AGENTPULSE_API_KEY` from its own
    process environment, not the shell that launched it — a GUI, IDE, or
    stale-terminal launch never sources `~/.agentpulse/env`, so an
    env-var-only header 401s silently there. **User scope**
    (`~/.claude/settings.json`, the default for `/setup.sh`,
    `agentpulse setup`, `install-local.ps1`, and `setup-hooks.sh`'s default
    `--scope global`) now embeds the literal key again, made acceptable by
    tightening the file to mode `0600` (POSIX) / a single-ACE user-only ACL
    (Windows) with a no-follow write (a symlinked `settings.json` is
    refused, not written through) — merging into an existing file preserves
    every other key already in it. **Project scope**
    (`setup-hooks.sh --scope project`, a repo's own `.claude/settings.json`,
    which may be committed) never gets a literal key — it keeps the
    `$AGENTPULSE_API_KEY`/`allowedEnvVars` form unconditionally, with a
    printed reminder to fully restart Claude Code (a GUI/IDE-launched
    instance may not see a shell-exported env var).
  - Regression coverage installs each of claude_code/codex_cli/copilot_cli
    (including `--scope project`) and the served `/setup.sh` against a
    temp `$HOME`, then scans every resulting file for the literal key —
    asserting it appears only in `hook-auth-header` and `env` (always,
    mode `0600`), and in `settings.json` only for user/global scope (also
    mode `0600`) — never in any project-scope file, at any permission.
    Also covers: an existing `settings.json`'s other keys survive the
    merge, and a symlinked `settings.json` is refused.
- **First-run signup on an SSO-fronted install.** When a forwardauth
  identity provider is configured (`FORWARDAUTH_TRUST_SECRET` set), signing
  in via SSO never creates a local account, so the local user count can
  stay at zero indefinitely. Previously, first-run signup's own gate
  (`AGENTPULSE_ALLOW_SIGNUP`, off by default) was the only thing standing
  between an anonymous visitor and self-registering a local admin on such
  an install — and unlike a non-SSO install, where the first real signup
  closes the window for good, an SSO-fronted install's local count never
  grows on its own, so a stray `AGENTPULSE_ALLOW_SIGNUP=true` left over
  from testing stays open forever instead of closing itself. Signup is now
  **closed by default** whenever a forwardauth provider is configured:
  boot logs one line stating that. Set `AGENTPULSE_ALLOW_SIGNUP=true`
  explicitly if you want local signup available alongside SSO — boot then
  logs a separate warning that it will stay open indefinitely for exactly
  the reason above, so the choice to keep it open isn't a silent one. The
  documented, recommended way to create a
  local admin on an SSO install remains `AGENTPULSE_LOCAL_ADMIN_USERNAME` /
  `AGENTPULSE_LOCAL_ADMIN_PASSWORD`, which is unaffected either way.
  Installs without forwardauth configured are unaffected.
- **Login timing for a disabled user.** `verifyCredentials` returned
  immediately for a disabled account, skipping the password-hash cost that
  every other failure path (unknown username, wrong password) pays — a
  timing side channel that could distinguish "this username exists but is
  disabled" from "wrong password." The disabled branch now runs the same
  dummy password verify as the other failure paths.
- **Forwardauth provider label.** `FORWARDAUTH_PROVIDER` is encoded
  directly into the synthetic SSO username as `sso:<provider>:<subject>`. A
  provider value containing `:` would make that encoding ambiguous; an
  empty or whitespace-only value would collide across installs. The server
  now refuses to boot with a clear error if the configured provider is
  invalid.

### Deprecated

- The following aliases were scheduled for removal in this release. They
  remain supported in 0.7.0 and **will be removed in v0.8.0**. Migrate now:
  - `AGENTPULSE_AUTHENTIK_TRUST_SECRET` env var → use `FORWARDAUTH_TRUST_SECRET`.
  - `agentpulse-strip-client-authentik` Traefik middleware → use
    `agentpulse-strip-client-forwardauth`.
  - `deploy/k8s/AUTHENTIK-FORWARDAUTH.md` → see `deploy/k8s/FORWARDAUTH.md`.
  - The `"authentik"` auth-source value → `"forwardauth"`.

### Upgrade notes

- **Migrations run at boot and are additive.** SQLite `0005`–`0008` and
  Postgres `0005`–`0009` apply automatically on first start. Nothing is
  dropped or rewritten.
- **Postgres owner index.** Postgres `0007` builds
  `idx_sessions_owner_last_activity` without `CONCURRENTLY`, which takes a
  `SHARE` lock on `sessions` while it builds, so hook writes wait. On a
  large table, pre-create it first with `CREATE INDEX CONCURRENTLY IF NOT
  EXISTS`; the migration then skips it. See `deploy/overlays/postgres/README.md`.
  The `pg_trgm` search indexes (`0006`) have their own out-of-band path in
  `deploy/k8s/README.md` ("Upgrading to migration 0006").
- **The instance stays in solo mode until you switch it.** Upgrading does
  not turn on team mode; an admin switches it in Settings → Team, or set
  `AGENTPULSE_MODE`.
- **Re-run relay setup on each machine** to pick up the current relay and
  hook shape (`setup-relay.sh`; re-running is safe and keeps your key and
  port). **Re-approve the Codex hooks** afterwards: the hook command
  changed, so Codex asks you to trust it again (`/hooks` inside Codex).
- **Exclude rule on Windows.** The PowerShell support for the exclude rule
  has not been tested on Windows.

## [0.6.0] — 2026-09-29

### Added

- **Copilot CLI support (AGEN-13) — labeled "contract not yet
  verified against a live Copilot CLI" until a live-payload diff passes.**
  AgentPulse now observes GitHub Copilot CLI sessions: 10 registered hook
  events (`sessionStart`, `sessionEnd`, `userPromptSubmitted`, `postToolUse`,
  `postToolUseFailure`, `agentStop`, `subagentStart`, `subagentStop`,
  `preCompact`, `errorOccurred` — `preToolUse`/`permissionRequest` are
  deliberately excluded, Copilot's fail-closed paths) posted as detached
  `command` hooks to `~/.copilot/hooks/agentpulse.json`, written only when
  `copilot` is detected on `PATH` or `~/.copilot` exists. Copilot is
  observed only (AgentPulse can't launch or steer it), shown with a
  dedicated badge and an "Observed only" hint on the session detail page
  and the Setup page. The canonicalizer accepts both Copilot's native
  camelCase payload shape and a Pascal/snake_case mirror, and caps
  `toolArgs`/`toolResponse` at 64 KiB. Codex CLI's own hook-event set also
  gains `SessionEnd` and `Interrupt` (10 → 12 total events); the
  Claude/Codex/Copilot event counts are now 16/12/10.
  **Known version-skew gap**: an `agentpulse-mcp` 0.2.0+ client's
  `list_sessions` can filter by `agent_type: "copilot_cli"`, but a server
  *older than this release* has no rows with that agent type and predates
  the unrecognized-`agent_type` 400 below — it silently returns zero
  sessions rather than an error, which can look identical to "the filter
  didn't apply." Upgrading the server to this release or later closes the
  gap (see "Fixed" below); there's no client-side way to detect an older
  server's feature set in the meantime. See
  `packages/agentpulse-mcp/README.md`'s Hardening roadmap.
- **MCP server (AGEN-12)** — `agentpulse mcp serve` exposes AgentPulse over the
  [Model Context Protocol](https://modelcontextprotocol.io) for external AI
  coding agents (Claude Code, Codex CLI, or any MCP-compliant client): 11
  observability read tools (sessions, search, timelines, AI digest/status/
  intelligence) plus orchestration tools (launch agents, prompt/stop/retry
  live sessions, template CRUD, HITL/inbox decisions), gated by a new
  `observe`/`manage` API key scope model. `observe` is provably secret-free
  at the REST boundary — reads that carry env vars, launch specs, claim
  tokens, or operator-authored project metadata are excluded from that tier
  and require `manage`. `agentpulse mcp install` mints a scoped key (or
  reuses one, with a scope preflight) and prints ready-to-paste Claude Code
  and Codex CLI configuration; the default is observe-only, with
  `--orchestrate` required for a manage-capable key plus a printed warning
  about what that grants. See [docs/MCP.md](docs/MCP.md) for the full tool
  catalog and a security section covering host-side confirmation limits
  (Codex CLI does not honor Claude Code's `_meta` confirmation hint).
- **`/health` dedup and oversize-drop counters (AGEN-16)** — `eventsDeduplicated`
  (an object with `deliveryRetry`, `toolUseRetry`, `contentWindow`, and
  `authority` counts, explaining *why* a dropped delivery was dropped),
  `legacyObserverDeliveries` (deliveries from a not-yet-upgraded Codex
  observer — see "Changed" below), and `oversizeDropped` (hook deliveries
  dropped for exceeding the request-body cap).
- **`X-AgentPulse-Delivery-Id` / `X-AgentPulse-Origin` request headers (AGEN-16)**
  on `POST /api/v1/hooks`. A caller that can retry a delivery (a relay, the
  Codex observer) stamps `X-AgentPulse-Delivery-Id` with a stable id for that
  delivery so a retry dedupes instead of storing a second copy;
  `X-AgentPulse-Origin: codex-observer` identifies deliveries from
  AgentPulse's own Codex rollout-file observer. Both are optional — an old
  or third-party caller that omits them falls back to the previous
  best-effort behavior.
- **`AGENTPULSE_CODEX_OBSERVER=off` (AGEN-16)** — environment variable for the
  local supervisor. Disables the Codex-observer fallback entirely, for hosts
  where native Codex hooks are already installed and working.
- **Per-session native-hook marker (AGEN-16)** — a marker file at
  `~/.agentpulse/codex-native/<session_id>`, written by AgentPulse's own
  hook-install tooling, lets the Codex observer detect that native Codex
  hooks already cover a given session and stand down for it instead of
  posting a second copy of every event. A missing marker means the observer
  posts (fail-open: a possible duplicate, never a lost event).
- **`GET /api/v1/projects/summary` + `list_projects_summary` MCP tool** — an
  observe-safe project list: `id`, `name`, `defaultAgentType`, `defaultModel`,
  `defaultLaunchMode`, and `githubRepoUrl` reduced to `origin`+`pathname`
  (userinfo, query string, and fragment all stripped). Registered ahead of
  `/projects/:id` so `summary` is never captured as an `:id`. The full-detail
  `GET /api/v1/projects` (and its `list_projects` MCP tool) remain
  `manage`-scoped — that DTO still carries arbitrary operator-set
  `notes`/`metadata` and an unredacted `githubRepoUrl`.
- **Relay diagnostics, status file, and statusline hint.** `GET /relay/diagnostics`
  on the local relay now reports `auth` (the key's scopes and any missing
  ones), `sync.codexNames`/`sync.claudeMd` status, `drift.relay`/
  `drift.statusline` (`ok`/`outdated`/`unknown`/`missing`, comparing your
  installed copy's checksum against the server's, via the new `/health`
  `clients` field below), `agents.codex_cli.status` (`hooks_not_firing`
  when the relay has evidence Codex has been active but no Codex hook has
  ever arrived — almost always the un-trusted-hooks gap on Codex 0.145+),
  and the hook queue depth. Whenever something needs attention, the relay
  writes one line to `~/.agentpulse/status`, which `scripts/statusline.sh`
  renders as a dim `· agentpulse: …` hint next to the session name in
  Claude Code's statusline. See README's "Checking on the relay" section.
- **`/health` `clients`** — checksums of the relay and statusline scripts
  this server ships (hashed from the same strings `/setup-relay.sh` splices
  into an install), so a running relay or statusline can detect drift
  against the server it's talking to without re-downloading anything.
- **Name-pin display and reset.** A session's manually-renamed state now
  reads "Renamed by you" (instead of the previous "Pinned by you", which
  collided with the unrelated grid-pin feature) in the session detail
  header, with a tooltip explaining that agent-suggested names won't
  replace it. A "Use agent name" button clears the pin and adopts the
  agent's current suggested name.
- **Setup page: relay card.** The Setup page now offers a "Use the relay
  instead of the manual hook steps" card for agents on other machines: it
  mints a scoped relay key (Hook ingest + Observe) with one click and shows
  the exact `setup-relay.sh` command to copy, including a
  `--codex-names agentpulse` checkbox for switching Codex's name policy.
- **First-run "where do your agents run" step.** `FirstRunWelcome` now asks,
  as its first step, whether agents run on this machine or elsewhere, and
  mints an API key scoped for that choice (ingest-only for direct hooks on
  this machine, ingest+observe for a relay on another machine) rather than
  a one-size-fits-all key.

### Changed

- ⚠ breaking — **Codex hooks are regenerated as `command` handlers.** Re-run
  the setup or relay installer, then run `/hooks` inside Codex once to trust
  the new entries — Codex 0.145+ silently skips untrusted hooks. See
  README's "Codex/Copilot command hooks" section for why HTTP-type hooks
  were dropped in favor of a detached shell command.
- ⚠ breaking — **`setup-relay.sh` requires a key with Hook ingest + Observe**
  (previously ingest-only was enough). The installer refuses a key missing
  Observe; pass `--allow-missing-observe` to install anyway with name/
  CLAUDE.md sync turned off.
- ⚠ breaking — **The relay rejects browser-origin requests.** Any request
  to the local relay carrying an `Origin` header, or a non-loopback/wrong-
  port `Host` header, is rejected with `403 { "error":
  "relay_rejects_browser_requests" }` instead of being proxied — a
  same-origin page in a browser tab can no longer use the relay's lent API
  key to reach the remote server.
- ⚠ breaking — **Codex thread-name sync is agent-configurable; dashboard
  renames now win by default.** A manual dashboard rename is written into
  Codex's own `session_index.jsonl` (so `/resume` shows it), and Codex-side
  renames no longer silently override a name you set on the dashboard — use
  "Use agent name" to pull Codex's name back. New relay option
  `--codex-names agentpulse|codex` (config `codex_name_policy`, default
  `codex`, the previous pull-based behavior): under `agentpulse`, every
  Codex session's dashboard name is pushed into Codex and Codex-side
  renames never reach the dashboard. To protect against a runaway rename
  loop, the relay pushes a given session's name at most 3 times an hour; a
  4th rename within that hour reaches Codex up to 60 minutes late (shown as
  `push_suppressed` in diagnostics).
- ⚠ breaking — **`PUT /api/v1/sessions/:id/native-name` accepts `ingest`-scoped
  keys** (previously `manage`-only) and is now rate-limited with a real
  `429`, unlike the hook-ingest firehose's always-`200` contract.
- ⚠ breaking — **Served installers (`/setup.sh`, `/setup-relay.sh`,
  `/install-local.*`) ignore the `Host` header's hostname**, using only its
  numeric port for same-machine installs; the server address for a remote
  relay install comes solely from `PUBLIC_URL`, never from a request
  header. `/setup-relay.sh` now returns `503` (with a message to set
  `PUBLIC_URL`) for any non-loopback request when `PUBLIC_URL` isn't
  configured, instead of guessing an address from the request.
- ⚠ breaking — **Async/detached hook events observe a 30-second terminal
  latch and a closed-turn rule.** Once a `SessionEnd` completes a session,
  a late-arriving event (other than a real `SessionStart`/
  `UserPromptSubmit` resume) within 30 seconds is still stored and
  broadcast but no longer reopens the session's status, `endedAt`, or
  `isWorking`; a `Stop`/`Interrupt` closes its `turn_id`, and a
  late-arriving `PreToolUse` for that same turn no longer reopens
  `isWorking` either. This bounds the delivery-order tolerance needed for
  Codex's detached command hooks, whose POSTs can interleave with logical
  turn order.
- ⚠ breaking — **Direct-install command hooks (Codex, Copilot) refuse to
  write when they can't confirm whether the server requires a key.** Before
  writing any hook, the installer probes `/api/v1/auth/me`. With a key
  supplied, the probe is informational only. With no key, it proceeds only
  on a confirmed `disableAuth: true`; otherwise it exits non-zero and
  writes nothing (previously it would write hooks that silently 401
  forever). Pass `--no-auth-check` to skip the probe and install anyway.
  Direct command hooks also now require **curl >= 7.55** and refuse to
  write below that floor — older curl silently sends no auth header at all
  for the `-H "@file"` form these hooks use.
- ⚠ breaking — **The API key is no longer written into shell rc files.**
  `claude_code` installs now write the key to a new `~/.agentpulse/env`
  file (mode `0600`) and add a key-free, idempotent source line to
  `.zshrc`/`.bashrc`/`.profile`; `codex_cli`/`copilot_cli` installs make no
  profile write at all (they already authenticated via the `0600`
  `~/.agentpulse/hook-auth-header`). An existing plaintext
  `export AGENTPULSE_API_KEY=...` line from an older install is left alone
  but the installer prints a warning and the exact `sed` command to remove
  it.
- **`GET /api/v1/sessions?fields=` opt-in narrow projection** — a
  comma-separated field list (used by the relay's per-tick Codex-name
  paging) that returns lightweight summary rows with no `total` count. An
  unrecognized field name 400s rather than silently falling back to full
  rows. Omitting `fields` is unchanged. Backed by a new
  `(agent_type, last_activity_at)` index (SQLite/Postgres migration
  `0004`) — see "Upgrade notes" and `deploy/k8s/README.md` for the
  Postgres index-build note.
- **Removed `scripts/codex-hook.sh`**, the old per-event Codex hook shim
  superseded by the shared command-hook generator. The setup and relay
  installers delete `~/.agentpulse/codex-hook.sh` on the next run if an
  older install left one; delete it by hand if you're not re-running the
  installer.
- **MCP package consolidated into this repo, published as `@agentpulse/mcp`**
  — `packages/agentpulse-mcp/` (directory and `agentpulse-mcp` binary name
  unchanged) is now the single source of truth for the MCP server package.
  It publishes to npm as `@agentpulse/mcp` (the unscoped `agentpulse-mcp`
  name is blocked by npm's similarity policy against the existing
  `agent-pulse-mcp`). The previously-split standalone repo
  `jstuart0/agentpulse-mcp` is retired; all future changes, releases, and
  issues go through this repo.
- **Hook-delivery dedup is now durable identity, not content comparison
  (AGEN-16)** — every stored event carries a server-derived `dedup_key`,
  and a database-level unique constraint on `(session_id, dedup_key)`
  prevents a retried delivery from being stored twice, surviving process
  restarts. Hook deliveries are keyed by the tool's own identity
  (`tool_use_id`) for tool calls and permission events, or by a hash of the
  whole delivery body otherwise — never by comparing event *content*, which
  is what caused repeated tool calls with the same tool name to collapse
  into one another under the old scheme. Events written by other paths
  (transcript reconciliation, managed-session state, AI proposals) keep the
  previous window-based dedup and are unaffected. See "Upgrade notes" below
  for the migration this requires.
- **Hook request bodies over the size cap are dropped, not stored in full
  (AGEN-16)** — `POST /api/v1/hooks` and `/api/v1/hooks/status` still always
  return `200` (never a `4xx`/`5xx`, so a relay never treats an oversize
  delivery as a hard failure), but an oversize body itself is discarded
  before it's parsed. When enough of a `/hooks` delivery's identity
  (session id, hook event name, and related fields) can still be recovered
  from the truncated start of the body, a placeholder row is stored instead
  ("Payload exceeded 16 MiB and was dropped") so the delivery isn't
  invisible; when it can't, nothing is stored for that delivery. Every
  dropped delivery is counted in `oversizeDropped` on `/health` either way.
- **Reserved payload prefix (AGEN-16)** — any top-level key in a hook payload
  whose name starts with `agentpulse_` (case-insensitive) is stripped before
  the payload is processed. That prefix is reserved for server-internal
  bookkeeping (e.g. the oversize placeholder marker above) and is never
  read from client-supplied input.
- **Session-scoped event reads are now ordered by row id (AGEN-16)**, not by
  creation timestamp, removing ordering ambiguity between events created in
  the same instant.
- **AI heuristics (the session-health classifier) now see every tool event
  for a session (AGEN-16)**, not just the ones that survived the old
  content-window collapse.
- **Observer-only Codex sessions show one row per completed turn (AGEN-16)**
  — a session covered only by the Codex observer (no native Codex hooks)
  now shows one "turn completed" row per model turn, matching Codex's own
  turn-completion event, instead of one row per assistant-message chunk.
  Intermediate per-chunk commentary isn't currently surfaced for
  observer-only sessions.
- **Upgrade Codex-observer-carrying supervisors together with the server
  (AGEN-16)** — an out-of-date supervisor posts hook deliveries the server
  now classifies as "legacy" (counted in `legacyObserverDeliveries`) and
  keeps on the previous window-based dedup behavior rather than the durable
  identity above, until the supervisor is upgraded.
- **`rawPayload` shape for hook tool and permission rows (AGEN-16)** — the
  raw `tool_response` copy on `PostToolUse`/`PostToolUseFailure` rows is now
  capped at 4,096 characters (with `tool_response_truncated`/
  `tool_response_chars` flags when cut), independently of the tighter
  2,000-char DB column. `tool_input` is no longer duplicated into
  `rawPayload` for hook tool/permission rows — it was already stored in the
  `toolInput` column — and is replaced with a `tool_input_in_column: true`
  marker. See `docs/MCP.md` for the consumer-facing note.
- **Event storage growth (AGEN-16)** — keeping every distinct tool call
  (rather than silently dropping most of them under the old dedup) grows
  event storage substantially. See "Upgrade notes" below for the measured
  figures and volume-sizing guidance.
- **ask-qa reads only the newest 2,000 events per session (AGEN-16)**,
  previously unbounded, to bound its context size.

### Fixed

- **Supervisor agent routes reachable with a supervisor credential only
  (AGEN-17)** — a mount-order bug put the machine-agent router
  (`/api/v1/supervisors/*`) inside the operator route bundle, after four
  routers whose wildcard `requireAuth()`/`requireOperatorScope()` middleware
  Hono merges across the whole parent router. Every agent-route call
  (`register`, `heartbeat`, `launches/claim`, `managed-session-state`,
  `provider-sync`, `control-actions/*`) was answered by the operator gate
  instead of the handler, needing a `manage`-scoped API key a remote
  supervisor process never carries — so any supervisor whose
  `supervisor.json` predates the AGEN-9 API-key-scope backfill crash-loops
  on every restart. The agent router is now root-mounted, ahead of the
  operator bundle, at both `/api/v1` and `/app-api/v1`; every agent handler
  still carries its own supervisor-credential (or, for `register`,
  enrollment-token) auth, and operator routes are unaffected. No client
  update is required — see the upgrade notes below.

- **Repeated tool calls with the same tool name were silently collapsed
  (AGEN-16)** — hook deliveries were deduplicated by comparing recent event
  *content* against a short rolling window, so e.g. 20 identical `Bash`
  calls in a session could be stored as 2 rows. Every hook delivery is now
  deduplicated by durable identity instead (see "Changed" above), so
  distinct tool calls, turns, and permission events are all stored.
- **Event-authority comparisons used the server process's local time zone
  instead of UTC (AGEN-16)** — under a non-UTC `TZ`, a cross-source
  comparison deciding which of two copies of the same event to keep (e.g. a
  transcript-sourced assistant message superseding a hook-sourced one)
  could misfire. These comparisons are now always UTC, regardless of the
  server's local `TZ`.
- **The live WebSocket feed could show a placeholder id for a newly-stored
  event, then a different id once the client polled (AGEN-16)** — causing
  the same event to render twice in the session timeline. The WebSocket
  broadcast now sends the row actually stored, with its real database id.
- **The AI digest's first day of a session's activity was silently excluded
  from the digest window (AGEN-16)**, due to a bare-timestamp parsing bug;
  it's now included.
- **SQLite full-text-search deletes were a full scan of the search index per
  deleted event (AGEN-16)** — deleting a session with tens of thousands of
  events could take minutes and risked a liveness-probe restart mid-delete.
  Search-index deletes are now keyed by row id, making session deletion
  proportional to the number of rows actually removed.
- **The SQLite search index was rebuilt on every server boot (AGEN-16)**,
  rather than only when it was actually behind; a database that's already
  caught up no longer pays that cost at startup.
- **Postgres search results had no stable tiebreaker (AGEN-16)** — two
  events with an identical timestamp could appear in a different order
  across otherwise-identical requests, including across pages. Postgres
  search now breaks ties by event id.
- **The AI watcher's transcript reader failed to parse Postgres-formatted
  timestamps (AGEN-16)**, silently dropping every event from the watcher's
  context on a Postgres-backed install. Fixed by routing through the shared
  timestamp parser used elsewhere.

- **`GET /sessions`, `/templates`, and `/search` returned zero results for
  an unrecognized `agent_type`/`agentType` filter instead of rejecting it
  (AGEN-44)** — an unknown value (e.g. a newer client's agent type this
  server doesn't know about) now 400s with
  `{ error: "invalid_agent_type", value, allowed }` naming the rejected
  value and the recognized list, instead of silently matching zero rows.
  Absent/empty `agent_type` is unchanged (no filter). The MCP server's
  error mapping surfaces this 400 with the same detail in the tool error
  text. `/sessions` and `/search` validate against the full observed
  `AGENT_TYPES` (including `copilot_cli`); `/templates` validates against
  the narrower launchable-only set, since a template can never target
  `copilot_cli` (see "Added" above).
- **Codex CLI hooks stopped firing on Codex >= 0.145** — the previous
  installer wrote `"type": "http"` hooks, a shape Codex 0.145 no longer
  supports; sessions from an up-to-date Codex silently stopped appearing.
  Fixed by moving to `command`-type hooks (see "Changed" above).
- **Session-name sync silently 403ing since the AGEN-9 API-key-scope
  backfill** — `PUT /native-name` required a `manage`-scoped key, which an
  ingest-only relay/statusline key never carries, so Claude/Codex name sync
  failed silently from a relay install. Fixed by accepting `ingest`-scoped
  keys on this one route (see "Changed" above).
- **The relay dropped hooks outright on a `401`/`403` response** from the
  server instead of retrying — a revoked/rotated key, or a brief
  auth-related server hiccup, would permanently lose the queued hook
  instead of holding it for the next successful auth. `401`/`403` (along
  with `408`/`429`/`5xx`) now retry like other transient failures; only a
  genuine `4xx` rejection (e.g. malformed payload) drops.
- **`byAgentType` on `GET /sessions/stats` omitted agent types with zero
  sessions** instead of reporting `0`, so a dashboard chart iterating the
  full agent-type list could read `undefined` for one it hadn't seen yet.
  Now zero-filled for every known agent type before the real counts are
  applied.
- **The launch recommender could suggest an observe-only agent type**
  (e.g. `copilot_cli`) as the recommended agent for a new launch, which
  can't actually be launched. Recommendations are now filtered to
  launchable agent types only.
- **Host-header injection in served installers** — `/setup.sh`,
  `/setup-relay.sh`, and `/install-local.*` previously could reflect an
  attacker-controlled `Host` header's hostname into the generated hook
  base URL or relay target. Both now use only the numeric port from `Host`
  for same-machine installs and take the server address solely from
  `PUBLIC_URL` for everyone else (see "Changed" above).
- **`GET /api/v1/search` 500'd on Postgres for any session-kind query** —
  the session-search query ordered by a `created_at` column that exists on
  `events` but not on `sessions` (which has `started_at`/
  `last_activity_at`). Fixed to order by `started_at`; pre-existing on
  Postgres installs, unrelated to this release's other Postgres changes.

### Security

- **Supervisors can only act on sessions they own (AGEN-15)** — before this
  fix, any enrolled supervisor could post `managed-session-state` or events
  for *any* session id (including fabricating a brand-new one, or promoting
  a hook-observed session it never launched), silently rebinding it and then
  receiving that session's future prompts — including injected environment
  variables (`launch.env`). Every supervisor write now resolves an owner of
  record (the launch claimant, else the session's managed row, launch
  status ignored) and rejects a non-owner with a uniform
  `403 { "error": "session_not_owned" }`. Claim routing, provider-sync
  listing, stale control-lock expiry, and the lifecycle/AI-classifier
  "is this session's supervisor connected" reads all resolve the same
  owner of record, so a legacy hijacked row self-heals with no migration
  the moment its rightful owner's launch is claimed. Correlation can no
  longer be overridden by a supervisor-supplied id that doesn't match the
  launch it's claiming.
- A `401` from a revoked or rotated supervisor credential during an
  in-session report (`codex-managed.ts`, `claude-headless.ts`) is now fatal:
  the supervisor logs the rejection, terminates every child process it's
  holding for that provider, and exits — instead of silently continuing to
  run with a dead credential. See `deploy/k8s/FORWARDAUTH.md`'s "Supervisor
  client behavior on a rejected in-session report" for the full behavior
  matrix (which calls are fatal-on-401 versus log-and-retry, and why).
- **Prompt and retry now resolve the same launch (AGEN-15)** — a managed
  session whose recorded `launchRequestId` is the legacy fallback shape
  (equal to its own session id, written when a report omitted a real launch
  id) previously left `retryLaunchForSession` unable to find that session's
  actual launch, while `queuePromptAction` already had this fixed. Both
  paths now resolve the real launch by correlation, and both apply the same
  cross-host guard: a managed row whose `launchRequestId` points at a launch
  correlated to a *different* session is rejected rather than acted on.
- The supervisor now bounds and sanitizes the server's response body and
  status text before logging either on a failed request — an oversized
  body, a forged log line, or a terminal escape sequence in a malicious or
  compromised server's response can no longer be written verbatim into the
  supervisor's local log.

- **Symlink-safe Codex/Copilot hooks.json writes** — every installer
  that writes `~/.codex/hooks.json` or `~/.copilot/hooks/agentpulse.json`
  (and their timestamped backups) — `scripts/setup-hooks.sh`,
  `scripts/setup-relay.sh`, the `/setup.sh` endpoint, `bin/cli.ts`, and
  `scripts/install-local.ps1` — now refuses a symlink (or, on Windows, any
  reparse point) at the destination or its parent directory instead of
  writing through it, matching the hook-auth-header file's existing
  guarantee.
- **`install-local.ps1` reparse-point guard on the API key file** —
  `New-ApHookAuthHeaderFile` and the `.agentpulse` directory it writes into
  are now checked for a reparse point before every write, closing the one
  write path on Windows that had no symlink/junction guard at all.
- **`AGENTPULSE_KEY` env var for the direct-install curl\|bash scripts** —
  `--key` is briefly visible in `ps` during a one-time install;
  `scripts/setup-hooks.sh` and the `/setup.sh` endpoint now also accept
  `AGENTPULSE_KEY=ap_xxx curl ... \| bash`, keeping the key out of the
  process list. (`scripts/setup-relay.sh` already supported this.)
- **`provider_event_name` is capped and control-character-stripped**
  — the Copilot canonicalizer's `provider_event_name` (sourced from the
  request body, the `?event=` hint, or `hook_event_name` — all
  attacker-influenced) is now bounded to 128 characters with control
  characters stripped, regardless of source. Audited whether it reaches an
  LLM prompt anywhere in `src/server/services/ai`/`ask`: it doesn't —
  both build their event summaries from the canonical `eventType`, not
  `providerEventType` — so this is defense-in-depth, not a fix for an
  existing prompt-injection path.

### Deprecated

- The following aliases were scheduled for removal in this release. They
  remain supported in 0.6.0 and **will be removed in v0.7.0**. Migrate now:
  - `AGENTPULSE_AUTHENTIK_TRUST_SECRET` env var → use `FORWARDAUTH_TRUST_SECRET`.
  - `agentpulse-strip-client-authentik` Traefik middleware → use
    `agentpulse-strip-client-forwardauth`.
  - `deploy/k8s/AUTHENTIK-FORWARDAUTH.md` → see `deploy/k8s/FORWARDAUTH.md`.
  - The `"authentik"` auth-source value → `"forwardauth"`.

### Upgrade notes

#### AGEN-17 / AGEN-15

If any of your supervisors have been crash-looping since the AGEN-9
API-key-scope backfill, do this before and right after deploying:

**Registration now retries forever with backoff instead of exiting** (also fixed in
this release): once you upgrade the server, a supervisor that's still
running (even mid-retry) reconnects on its own — you don't need to manually restart
it. The per-OS restart notes below (3, 4) are for a supervisor whose *process* actually
stopped (e.g. Windows' scheduled task, or a systemd unit that hit its restart-limit
before this fix shipped), not for one that's simply still retrying.

1. **Inventory and cancel stale `validated` launches** before deploying —
   one could dispatch to the first supervisor that claims it after
   recovery. The population is normally small (a launch left unclaimed when
   the outage began, or a dashboard retry). See the stale-launch query in
   `deploy/k8s/FORWARDAUTH.md`.
2. **Revoke any stopgap `manage`-scoped API key** you put in a supervisor's
   `supervisor.json` as a workaround. That file is world-readable (`0644`)
   by default, so treat a `manage` key placed there as compromised the
   moment it's written — revoke it promptly rather than "eventually" once
   the supervisor is back to using its own credential.
3. **Windows**: the scheduled task only triggers `-AtLogOn` and doesn't
   auto-restart on failure — run `Start-ScheduledTask AgentPulseSupervisor`
   or log back in.
4. **Linux**: if `systemctl --user status agentpulse-supervisor` shows
   `start-limit-hit`, run `systemctl --user reset-failed` before restarting.
5. **A revoked or rotated credential needs `/admin/supervisors/:id/rotate`**,
   never a fresh enrollment — rotate keeps the supervisor's id, and
   therefore every session it already owns. A brand-new enrollment mints a
   new id that owns none of the host's prior sessions.
6. **Optional**: run the ownership audit
   (`deploy/k8s/FORWARDAUTH.md`) to find any session rows left with a stale
   recorded owner from before this fix.
7. **Archive** `~/.agentpulse/logs/supervisor.err.log` if it grew large
   during the outage — the upgrade doesn't truncate it.

#### AGEN-16

- **Database migration (AGEN-16)**: this release adds a `dedup_key` column
  and two indexes to the `events` table. **Back up your SQLite database
  before upgrading** (see `deploy/k8s/BACKUP-RESTORE.md`). On Postgres,
  building the indexes takes a `SHARE` lock on `events` — see
  `deploy/k8s/README.md` → "Upgrading to migration 0003" for the
  out-of-band index-build procedure and the required `pg_index.indisvalid`
  verification step; run it in a maintenance window on a large table.
- **Storage growth (AGEN-16)**: on a 30-day replay of a real workload, event
  storage after the growth mitigations above grew roughly 840 MB / 30 days
  on SQLite (about 28 MB/day on average, up to ~137 MB/day at peak). A 1Gi
  volume on a storage class that enforces the PVC's size request fills in
  roughly 37 days at that rate; `local-path` volumes are bound by node disk
  instead and aren't affected the same way. Size the volume accordingly —
  see `deploy/k8s/README.md` → "Data volume sizing". Retention enforcement
  isn't implemented yet and is tracked as a follow-up.
- **Old (unstamped) relays (AGEN-16)**: a relay that hasn't been upgraded to
  send `X-AgentPulse-Delivery-Id` can store a retried non-tool hook (a
  `Stop` or a prompt) twice if the relay retries a delivery. Tool calls are
  unaffected — they dedupe on their own `tool_use_id` regardless of the
  header. Upgrade the relay to close this window.
- **API keys (AGEN-16)**: use one ingest API key per producer host. Dedup
  identity is scoped per API key, so rotating a key defeats deduplication
  for any retry that straddles the rotation — a rare, fail-open case that
  produces an extra stored copy, never a lost event.

#### AGEN-13

- **Database migration**: this release adds one index,
  `idx_sessions_agent_type_last_activity`, on
  `sessions (agent_type, last_activity_at)`. It's idempotent
  (`IF NOT EXISTS`) on both SQLite and Postgres. On Postgres, building it
  takes a `SHARE` lock on `sessions` for the build's duration — milliseconds
  on a small-to-moderate table, safe to run inline at boot. On a large
  table, pre-create it out-of-band before rolling out — see
  `deploy/k8s/README.md` → "Upgrading to migration 0004" for the exact
  `CONCURRENTLY` command and the `pg_index.indisvalid` verification step.
- **Re-run every installer after upgrading** — `setup-hooks.sh`,
  `setup-relay.sh`, and `/setup.sh`. Codex's hooks are rewritten in the new
  `command` shape (your old `hooks.json` is backed up first), and you'll
  need to run `/hooks` inside Codex once afterward to trust them; a
  relay's key needs Observe in addition to Hook ingest, or pass
  `--allow-missing-observe`; and an existing plaintext key export in your
  shell rc file is left in place with a removal warning, not edited
  automatically — see "Changed" above for the exact new layout.
- **`PUBLIC_URL` is now load-bearing for `/setup-relay.sh`.** Without it
  (or with a `localhost` value), the served relay installer 503s for
  anyone not on the server's own machine. The Kubernetes manifests already
  set it (`deploy/k8s/02-configmap.yaml`); other deployments should confirm
  it's set to a URL your remote machines can actually reach.

## [0.5.0] — 2026-07-17

Client-currency release: brings AgentPulse fully current with Claude Code
2.1.212 and Codex CLI 0.144.5 (audit F1–F9), adds permission-wait visibility,
Claude native session-name sync, per-host client versions, and a permanent
hook-event parity guard.

### Added

- **Claude Code hook refresh (F4)** — six new hook events registered across
  every wiring site: `PermissionRequest`, `PermissionDenied`, `Notification`,
  `PreCompact`, `PostCompact`, `PostToolUseFailure` (10 → 16 total events).
  Permission events land under a new `permission_event` category, distinct
  from the silent `system_event` else-branch; compaction and notification
  events stay `system_event`. A session blocked on a permission prompt now
  visibly flips to the existing `"waiting"` semantic status and reverts once
  resolved (state tracked in `sessions.metadata.permissionWait`, correlated
  by `tool_use_id` with an anonymous-count fallback — see Decision 10 in the
  client-currency remediation plan for the full concurrency model). Unknown
  hook event names now log once per distinct name instead of silently
  dropping content. New architecture guard `check:hook-event-parity`
  (wired into `check:architecture`) fails CI if any of the seven Claude/Codex
  wiring-site event lists drift from the `src/shared/types.ts` unions.

- **Codex CLI hook refresh (F3)** — five new hook events registered across
  every Codex wiring site: `SubagentStart`, `SubagentStop`, `PermissionRequest`,
  `PreCompact`, `PostCompact` (5 → 10 total events, confirmed against the
  official hooks docs and empirically against codex-cli 0.144.5's
  `codex features list`/`codex doctor` output — the audit's earlier "9 total"
  claim was off by one). All five reuse normalizer branches already built in
  the Claude Code hook refresh (F4) — `SubagentStart`/`SubagentStop` land as
  `progress_update`, `PermissionRequest` as `permission_event`,
  `PreCompact`/`PostCompact` as `system_event` — no normalizer changes were
  needed. Live-verified on 0.144.5: `codex doctor` reports
  `[features] codex_hooks = true` as a recognized **legacy alias for
  `hooks`**, which is `stable`/enabled by default with zero config — the flag
  is no longer required but remains harmless, so setup scripts keep writing
  it for compatibility with older codex-cli installs. All Pattern-C
  edit-point comments/prose updated to say so. The stale
  `src/supervisor/index.ts` observer comment ("sessions appear even when
  Codex's own HTTP hooks don't fire") is corrected: hooks are the primary
  source since 0.124.0, the observer stays as belt-and-suspenders + backfill.

- **Snippet status-enum parity (F6)** — `snippets/agents-md-snippet.md`'s
  reported-status enum now matches `snippets/claude-md-snippet.md` and the
  server's canonical `SEMANTIC_STATUSES`: `researching|implementing|testing|
  debugging|reviewing|documenting|planning|waiting`. The Codex snippet was
  missing `reviewing`, `documenting`, and `waiting`. Docs-only — no code
  reads the enum outside `src/shared/constants.ts` and `StatusBadge.tsx`.

- **Claude native session-name pull sync (F5)** — `scripts/statusline.sh`
  now reads Claude Code's native `session_name` from the statusline JSON and
  pushes it into AgentPulse's `displayName` via a new
  `PUT /api/v1/sessions/:id/native-name` route, fire-and-forget with a 1s
  timeout and full output redirection so it can never corrupt or slow the
  rendered statusline. Pull-only in this release — there's no supported way
  to write a name back into Claude Code's own session store. A manual
  dashboard rename always wins: renaming a session sets
  `metadata.renameSource = "user"`, and the native-name route refuses to
  overwrite a session carrying that flag. The route 404s on an unknown
  session (a deliberate departure from `/rename`'s silent no-op) so the
  statusline caller can distinguish "not yet ingested — retry next render."
  Already-installed statuslines are a manually-copied file and need
  re-copying to pick up the sync — see the new Statusline section in
  README.md.

- **Client binary version awareness (F7)** — the supervisor now captures
  each configured Claude/Codex executable's reported version
  (`<exe> --version`, ~2s timeout) at registration and exposes it as
  `capabilities.executables.{claude,codex}.binaryVersion` alongside the
  existing `resolvedPath`. HostsPage renders it next to the resolved path
  ("claude 2.1.212 — /path", falling back to "version unknown"). Field is
  additive and optional — older supervisors registering without it remain
  valid. Also: `providerProtocolVersion` capture for managed Codex launches
  now warns once per distinct value when the app-server's `initialize`
  response omits or malforms `protocolVersion`, instead of silently
  coercing to `"app-server"`.

### Changed

- **Codex CLI upgraded 0.142.5 → 0.144.5.** Installed via the global npm
  package `@openai/codex`, not Homebrew — the CLI is not brew-managed on
  this install path, correcting an earlier assumption. Post-upgrade smoke
  checks: `codex --version` reports `0.144.5`; the rollout-file observer's
  session directory layout (`~/.codex/sessions/YYYY/MM/DD/`) is unchanged
  and today's rollout files still start with a valid `session_meta` JSON
  record; `codex app-server --help` still exposes the app-server subcommand
  and `--listen` flag (exit 0); `~/.codex/config.toml`'s
  `[features] codex_hooks = true` block is untouched by the upgrade.

### Removed

- **Dead `turn_id` payload-shape agent-detection fallback (F8)** —
  `detectAgentType` no longer falls back to inspecting `payload.turn_id`;
  every Codex producer (observer, setup-generated hooks, relay) has always
  sent the `X-Agent-Type: codex_cli` header, so the fallback never fired.
  Detection is now header-only, defaulting to `claude_code` when the header
  is absent or unrecognized. The now-unused `turn_id?` field is removed
  from `HookEventPayload` and the observer's local `HookPayload` type.

This closes out the client-currency remediation campaign (F1–F9): Codex CLI
upgraded to 0.144.5, pricing table covers Claude 5 / gpt-5 / o-series models
with a safer fallback rate, Claude and Codex hook-event lists are current
(16 and 10 events respectively) with a permission-wait dashboard signal and
a drift guard protecting parity going forward, snippet status enums match,
Claude's native session name pulls into the dashboard, client binary
versions surface on HostsPage, and the Postgres CI job is green.

## [0.4.0-pre.2] — 2026-05-05

### Added

- **Generic forwardauth abstraction** — AgentPulse SSO now works with any
  forwardauth-capable identity provider, not just Authentik. Configure the provider
  via `FORWARDAUTH_PROVIDER` (label, defaults to `"authentik"`) and
  `FORWARDAUTH_HEADER_*` env vars (header names, default to Authentik values).
  Existing Authentik operators upgrade with zero migration burden — defaults preserve
  current behaviour.

- **`FORWARDAUTH_TRUST_SECRET` env var** — new canonical name for the shared-secret
  trust gate. The deprecated alias `AGENTPULSE_AUTHENTIK_TRUST_SECRET` continues to
  work for one release (boot-time deprecation warning emitted when only the legacy
  name is set). Both env vars are bound to the same Kubernetes Secret field
  (`FORWARDAUTH_TRUST_SECRET` in `01-secret-template.yaml`) so operators rotate in
  one place.

- **`provider` field in `/auth/me`** — the response now includes `provider: string | null`
  alongside the existing `source` field. For forwardauth sessions, `provider` reflects
  the configured `FORWARDAUTH_PROVIDER` value (e.g. `"authentik"`, `"authelia"`).
  The dashboard UI reads `provider` to label the user menu (falls back to `"SSO"`).

- **`agentpulse-strip-client-forwardauth` Traefik middleware** — generic name for the
  header-strip middleware (previously `agentpulse-strip-client-authentik`). The IngressRoute
  now references the new name. The legacy `agentpulse-strip-client-authentik` resource
  is kept as a duplicate for one release so existing overlays referencing the old name
  continue to work.

- **`deploy/k8s/FORWARDAUTH.md`** — restructured setup guide covering Authentik,
  Authelia, oauth2-proxy, Pomerium, and Cloudflare Access with provider-specific
  `FORWARDAUTH_HEADER_*` values for each. Old `AUTHENTIK-FORWARDAUTH.md` is now a
  one-line redirect stub (retained for one release to avoid breaking external links).

- **`scripts/check-no-authentik-literals.ts` architecture guard** — fails CI when a
  new `X-Authentik-` header literal appears in `src/` outside the explicitly allowlisted
  files (`src/server/config.ts` and `src/server/auth/middleware.ts`). Wired into
  `bun run check:architecture`.

### Deprecated

- `AGENTPULSE_AUTHENTIK_TRUST_SECRET` env var — use `FORWARDAUTH_TRUST_SECRET`.
  Accepted for one release with a boot-time warning. Removed next release.

- `agentpulse-strip-client-authentik` Traefik Middleware resource — renamed to
  `agentpulse-strip-client-authentik`; the legacy resource is kept as a duplicate for
  one release. Removed next release.

- `deploy/k8s/AUTHENTIK-FORWARDAUTH.md` — renamed to `deploy/k8s/FORWARDAUTH.md`.
  The stub redirect at the old path is retained for one release. Removed next release.

---

## [0.4.0-pre.1] — 2026-05-05

Post-release fixes surfaced during the live rollout of `v0.4.0` to the thor homelab cluster.
The core postgres-backend campaign shipped clean against the test suite; these four issues only
appeared during actual Kubernetes deployment against a real Authentik/Traefik stack. Operators
upgrading from any pre-postgres version should apply this patch before deploying v0.4.0 in production.

### Fixed

- **`.dockerignore` exception for `deploy/k8s/scripts/`** — the `deploy/` exclusion in `.dockerignore`
  prevented `scripts/build-and-push.sh` from building the `agentpulse-backup` image because
  `Dockerfile.backup` needs `run-backup.sh` and `retention.sh` from that directory. Added
  `!deploy/k8s/scripts/` exception so both Dockerfiles build correctly from the same context.
  (`a88d289`)

- **backup-sidecar `cpu` request raised from `10m` to `50m`** — the request fell below the
  `08-limitrange.yaml` floor of `50m` (added in the same campaign as the sidecar). Pods were
  rejected at admission. The 50m value is a scheduler-accounting floor; the sidecar is idle
  except during the daily 04:15 UTC backup window. (`a88d289`)

- **`AGENTPULSE_PG_POOL_MAX` secretKeyRef marked `optional: true`** — operators upgrading from
  a pre-postgres install (where the secret key was never created) got `CreateContainerConfigError`
  on every pod start. The app already defaults to 10 when the env var is absent; the optional flag
  lets the kubelet tolerate a missing key without blocking the pod. (`a88d289`)

- **`AGENTPULSE_AUTHENTIK_TRUST_SECRET` wired into base deployment** — the audit-remediation
  campaign (v0.3.0) added the in-process trust gate but never wired the corresponding env var
  binding into `04-deployment.yaml`. Every Authentik-authenticated request fell through to
  local-auth because `verifyAuthentikSecret()` read an empty config value. Wired with
  `optional: true` so SQLite/local-auth-only deployments boot without configuring the secret.
  (`b0f16ea`)

- **`authRouter` mount moved to root app to fix 401 on `/api/v1/auth/me`** — Hono cascades
  `.use("*", requireAuth())` from sibling routers across the entire parent router when merged
  with `api.route()`. With `authRouter` under the api bundle, every `/api/v1/auth/*` request
  hit `requireAuth()` before reaching the handlers — turning the intentionally-unauthenticated
  `/auth/me` into a 401, which broke the login page. Moved to `app.route("/api/v1", authRouter)`
  mirroring the existing `cspReportRouter` and `telegramWebhookRouter` pattern. (`403a4d5`)

- **OIDC trust gate completed end-to-end** — the v0.3.0 trust-gate design left header injection
  unimplemented. The base manifest stripped the `X-Authentik-Verify` header on input and listed
  it in `authResponseHeaders`, but nothing actually emitted it, so the gate rejected 100% of
  Authentik-authenticated requests. The working path is a Traefik `headers` middleware
  (`agentpulse-inject-verify`) that injects the shared secret after forwardauth passes — not an
  Authentik property mapping (which populates JWT id_token claims, not forwardauth response
  headers). Added the middleware to `06-middleware.yaml` and wired it as the third step in the
  protected-route chain (strip → forwardauth → inject-verify) in `07-ingressroute.yaml`. (`dc94356`)

- **Public-route bypasses added to IngressRoute** — three path groups were missing from the
  public (no-forwardauth) route entries, causing browsers to receive Authentik 302 redirects for
  content that must be reachable unauthenticated: `/api/v1/ready` (kubelet readiness probe),
  `/assets/*` (Vite JS/CSS chunks — Authentik's 302 response broke Vite's dynamic import with a
  MIME mismatch), and `/api/v1/auth/{me,login,logout,signup}` (login-page bootstrap calls).
  `/api/v1/auth/change-password` remains protected (enforces `requireAuth()` in-handler). (`dc94356`)

## [0.4.0] — 2026-05-05

This release adds a complete PostgreSQL backend at parity with the existing SQLite path.
Operators can now run AgentPulse against a managed Postgres instance for multi-replica
deployments. SQLite remains the default for OSS quickstart and single-machine use.

Plane ticket: [AGEN-3](https://plane.xmojo.net/agile-solutions-group/projects/7ec41b9d-5efa-4f56-bc82-930f76b01345/).
Branch: `feat/postgres-backend` — 13 commits, 147 files changed.

### Added

- **PostgreSQL backend** — set `DATABASE_URL=postgres://...` at boot; AgentPulse resolves
  the dialect once at startup (`config.dialect`, memoized) and opens a postgres-js
  connection pool. All API endpoints behave identically on both backends.
- **Drizzle-kit migration runner** — fresh SQLite installs and all Postgres installs now
  use Drizzle migrate instead of the legacy `initializeDatabase()` DDL block. Generated
  baselines committed at `drizzle/sqlite/0000_*.sql` and `drizzle/postgres/0000_*.sql`
  (29 tables, 7 cascade FKs, composite PK on `ai_daily_spend`, 6 partial-WHERE unique
  indexes on Postgres).
- **Dual-dialect schema split** — `src/server/db/schema/{core,ai,ask-projects}/` with
  per-table files and a column-factory pattern. Per-dialect entry files (`schema/sqlite.ts`,
  `schema/postgres.ts`). Runtime barrel (`schema/index.ts`) re-exports the SQLite set for
  existing callers (12 importers still on legacy path — follow-up).
- **`withTransaction()` helper** — dialect-aware transaction wrapper. Includes a runtime
  guard that throws on async-callback misuse (bun-sqlite Drizzle silently disables rollback
  on async callbacks — the guard prevents this class of bug going forward).
- **`PostgresSearchBackend`** — implements the `SearchBackend` interface with ILIKE-based
  full-text search. `SearchResult.backend` is now `"fts5"` (SQLite) or `"postgres-ilike"`
  (Postgres). The `"postgres-tsvector"` value is reserved for a follow-up campaign.
- **SQL helpers** (`src/server/db/sql-helpers.ts`) — `nowSql`, `intervalSecondsSql`,
  `jsonExtractText`, `likeStartsWith`, `likeContains`, `executeRows`; dialect-aware,
  with rendered-SQL assertions in tests.
- **GHA two-job CI** — `test-sqlite` runs on every push; `test-postgres` runs on push to
  `main`/`dev` with a `postgres:16-alpine` service container and healthcheck.
- **`deploy/overlays/postgres/`** — Kustomize overlay that removes the SQLite backup
  sidecar, switches to `RollingUpdate`, and wires `DATABASE_URL` from a Postgres connection
  string. Pre-flight checklist and README at `deploy/overlays/postgres/README.md`.
- **`AGENTPULSE_PG_POOL_MAX`** env var — integer [1, 100], defaults to 10. Invalid values
  log a warning and fall back to 10.
- **`AGENTPULSE_LEGACY_INIT`** env var — set to `"false"` to force Drizzle migrate on an
  existing SQLite install (opt-in; unset preserves legacy path for existing installs).
- **`isUniqueViolationError` helper** — narrow-catches Postgres SQLSTATE `23505` and
  SQLite `SQLITE_CONSTRAINT_UNIQUE` for portable duplicate-detection in service code.
- **Advisory lock boot serialization** — Postgres installs acquire a session-level
  `pg_advisory_lock(2850603287)` on the migration client connection before running
  migrations. Safe for rolling deploys with multiple replicas booting simultaneously.
- **Architecture guards** — `scripts/check-no-bun-sqlite-only-apis.ts` (prevents
  bun-SQLite-only APIs in dialect-shared paths) and `scripts/check-no-legacy-schema-import.ts`
  (flags direct imports of the deprecated `schema.ts` shim).
- **Test harness** — `test-utils/backend.ts` exports `describeSqliteOnly`, `describePostgresOnly`,
  `itSqliteOnly`, `itPostgresOnly` for gating dialect-specific tests. 9 existing test files
  reclassified as SQLite-only.
- **7 follow-up plan stubs** in `thoughts/postgres-followup-plans/`: pgvector embeddings,
  jsonb raw_payload, LISTEN/NOTIFY transcript sync, tsvector search, FOR UPDATE SKIP LOCKED
  leaser, deterministic Postgres search rank, and legacy-init removal.

### Changed

- **`DATABASE_URL` base manifest default changed from a non-functional Postgres placeholder
  to `""`** — existing installations applying the base manifests now get SQLite by default
  rather than failing on the old placeholder URL. Operators who want Postgres apply the
  `deploy/overlays/postgres/` overlay.
- **`config.dialect`** replaces the deprecated `useSqlite` export in `src/server/db/dialect.ts`.
  The old export is retained as a deprecated alias for one release.
- **`src/server/db/__test_db.ts`** moved to `src/server/db/` (canonical location). A
  re-export shim at the old path remains for one release.
- **`initializeDatabase()` is now async** — any caller that was not `await`ing it would
  have a bug; verified clean across all callers.
- **`bun run db:migrate`**, **`db:push`**, **`db:studio`** (bare) removed — use the
  per-dialect variants (`db:migrate:sqlite`, `db:migrate:postgres`, etc.).

### Limitations (documented deferrals)

- **Vector search is SQLite-only.** `event_embeddings` and the embedding + vector-enricher
  services are gated on `config.dialect === "sqlite"`. The pgvector port is a follow-up
  campaign (`thoughts/postgres-followup-plans/pgvector-event-embeddings.md`).
- **Postgres search uses ILIKE, not tsvector.** Adequate for moderate event volumes.
  A tsvector migration for high-volume deployments is a follow-up
  (`thoughts/postgres-followup-plans/tsvector-search-perf.md`).
- **No SQLite→Postgres data migrator.** Postgres installs start fresh. Migrating existing
  data requires a manual `pg_dump` / COPY or a custom migration script.
- **12 settings importers still on legacy schema barrel** — tracked via `TODO(Phase 2b)` in
  `schema/index.ts`; will be addressed alongside `sqlite-legacy-init-removal.md`.
- **`Postgres json` (not `jsonb`)** — JSON columns match the SQLite `text({mode:'json'})`
  runtime contract. GIN indexes on payload fields are a follow-up (`jsonb-raw-payload.md`).

## [0.3.0] — 2026-05-05

This release is the audit-remediation campaign (P1–P15). The primary goal was
hardening the public-facing security posture before broader OSS distribution.
All breaking changes are listed first; other changes follow.

### Breaking changes

- ⚠ breaking — **`HOST` default changed from `0.0.0.0` to `127.0.0.1`.**
  Running `bun run start` (bare, without Docker) now binds to localhost only.
  To restore the previous behaviour, set `HOST=0.0.0.0` in your environment.
  The `Dockerfile` already sets `ENV HOST=0.0.0.0` so container deployments
  are unaffected.

- ⚠ breaking — **`AGENTPULSE_ALLOW_SIGNUP` default changed from `true` to `false`.**
  The first-run signup flow is now opt-in. Set `AGENTPULSE_ALLOW_SIGNUP=true`
  to allow open signup on an empty instance. Existing installs with users already
  created are unaffected — signup was already blocked once any user existed.
  The flag `auth.firstRunCompleted` is written atomically in the same SQLite
  transaction as the user row; two concurrent signup requests on an empty instance
  now guarantee exactly one succeeds.

- ⚠ breaking — **Settings allowlist (replaces prefix denylist).** `PUT /api/v1/settings`
  now rejects any key not explicitly listed as user-settable, returning
  `{ "error": "key_not_user_settable", "key": "..." }` with HTTP 403. Previously
  the endpoint blocked only `ai.*` / `vectorSearch.*` / `telegram:credentials`
  prefixes; all other keys were accepted. Service-internal callers already
  pass `{ allowProtected: true }` and are unaffected.

- ⚠ breaking — **Authentik trust secret required for SSO deployments.**
  Set `AGENTPULSE_AUTHENTIK_TRUST_SECRET` to the shared secret configured in
  Authentik's property mapping for the agentpulse proxy provider. AgentPulse
  verifies the `X-Authentik-Verify` header on every SSO request using
  `crypto.timingSafeEqual` with a length guard. Missing or mismatched secret
  strips all Authentik identity headers and treats the request as unauthenticated.
  Rotation procedure: regenerate the secret → update Authentik property mapping
  value + AgentPulse k8s Secret → restart agentpulse pod. Traefik holds no secret
  and is unchanged across rotations. See `deploy/k8s/AUTHENTIK-FORWARDAUTH.md`
  and `deploy/k8s/RUNBOOK-secrets-rotation.md`.

- ⚠ breaking — **`source` string changed for 4 proposal-decision events.**
  The events `proposal_accepted`, `proposal_declined`, `proposal_auto_applied`,
  and `proposal_expired` now carry `source: "managed_control"` instead of
  `source: "observed_hook"`. Downstream log queries or metrics that key on the
  literal string `"observed_hook"` for these events will silently stop matching.
  Update filters to `"managed_control"`.

- ⚠ breaking — **Hook ingest always-200 contract reaffirmed.**
  Rate-limited hook drops are silent (the agent never sees an error). The drop
  counter is exposed in `GET /api/v1/health` under `ingestCounters`. Any
  monitoring or alerting that expected non-200 responses from `/api/v1/hooks`
  under load needs to switch to polling the health endpoint counter.

- ⚠ breaking — **Graceful drain on SIGTERM (k8s deployments).**
  The pod's `preStop` hook calls `POST /api/v1/internal/drain` (loopback-only)
  which sets `shuttingDown = true` and polls until in-flight event processing
  completes. Readiness goes 503 immediately. `terminationGracePeriodSeconds: 90`
  in the deployment gives 30 s preStop budget + 60 s post-TERM grace. The
  `/api/v1/internal/*` path is excluded from all public IngressRoutes.

- ⚠ breaking — **Image-tag-by-SHA convention; `imagePullPolicy: IfNotPresent`.**
  The k8s deployment manifest pins the image to a specific commit SHA tag
  (e.g. `ghcr.io/jstuart0/agentpulse:<sha>`). Run `./scripts/build-and-push.sh`
  to build and get the printed SHA, then update `deploy/k8s/04-deployment.yaml`
  (or your homelab overlay) before applying. `imagePullPolicy: IfNotPresent`
  is now set explicitly. The prior `:latest` reference is removed.

- ⚠ breaking — **Storage stance: SQLite stays on local-path PVC.**
  Do NOT relocate `agentpulse.db` to an NFS-backed storage class. SQLite WAL
  mode requires shared-memory semantics that break on network filesystems; this
  causes silent corruption. Durability is provided by a nightly in-pod
  `backup-sidecar` container that writes `.backup` snapshots to a separate
  NFS-backed PVC (`agentpulse-backups`). Restore runbook: `deploy/k8s/BACKUP-RESTORE.md`.
  PostgreSQL backend (the long-term answer) is the explicit next epic.

### Changed

- **Docker host-publishing.** All documented `docker run` examples with
  `DISABLE_AUTH=true` now use `-p 127.0.0.1:3000:3000` instead of
  `-p 3000:3000`. The old form published the auth-disabled server on all host
  network interfaces. A startup warning fires when `DISABLE_AUTH=true` and
  `HOST=0.0.0.0` are both active, reminding operators to use the
  `127.0.0.1:` host-binding prefix.

- **CSP-Report-Only header shipped.** Every response now includes a
  `Content-Security-Policy-Report-Only` header. Violations are collected at
  `POST /api/v1/csp-report` as structured JSON. No content is blocked in this
  release. Enforcement mode (`Content-Security-Policy`) will follow once reports
  are clean in production.

- **WebSocket Origin validation strict everywhere.** The WS upgrade handler
  now validates `Origin` against `PUBLIC_URL` in all environments (no
  `NODE_ENV=development` bypass). Vite's dev server proxies WebSocket same-origin
  so development workflows are unaffected.

- **Lazy DB initialization + AI module split.** `src/server/db/client.ts` is
  now lazy-initialized on first use rather than at import time, eliminating the
  startup race between the module-level DB handle and `initializeDatabase()`.
  The AI route module is split into `ai-providers.ts`, `ai-watcher.ts`,
  `ai-inbox.ts`, `ai-intelligence.ts`, `ai-status.ts`, and `ai-gates.ts`
  to reduce cold-start time for non-AI installs.

- **Accessibility — critical fixes.** Every interactive element now has a
  visible focus ring and a descriptive `aria-label`. Keyboard navigation through
  session cards, inbox items, and templates is complete. Color-contrast failures
  resolved across dashboard, inbox, and session detail.

- **Prompt injection nonce.** User-supplied content rendered in the dashboard
  is wrapped in a nonce-validated sanitizer to prevent injected HTML from
  executing in the browser context.

- **`evaluation-report.md` moved** from project root to `thoughts/audits/`
  (`thoughts/` is gitignored in OSS commits). All 22 audit findings from the
  April 2026 code-health audit are closed by this release.

### Added

- `deploy/k8s/BACKUP-RESTORE.md` — restore runbook for the in-pod backup sidecar.
- `deploy/k8s/AUTHENTIK-FORWARDAUTH.md` — Authentik property-mapping setup guide.
- `deploy/k8s/RUNBOOK-secrets-rotation.md` — Authentik trust secret rotation steps.
- `deploy/k8s/` manifests: LimitRange, ResourceQuota, NetworkPolicy, ServiceAccount,
  backup PVC, backup-sidecar container in deployment.
- `GET /api/v1/sessions/:id/claude-md` and `PUT /api/v1/sessions/:id/claude-md`
  endpoints for per-session CLAUDE.md management (replaces the earlier
  `/api/v1/agents-md` proxy, which was a fetch-through to the filesystem).
- `src/supervisor/` — local supervisor process for same-machine launch/control.
- Dev commands: `bun run dev:supervisor`, `bun run test`, `bun run test:watch`,
  `bun run check:fix`, `bun run check:architecture`.

## [0.2.0-pre.10] — 2026-05-01

Reliability hotfix for two stacked production issues that were
surfacing as user-visible "could not connect to the LLM" / "network
error" messages from Ask and Telegram.

### Fixed

- **Cold-load LLM timeouts.** The Ask sync and streaming paths used a
  60s timeout on the LLM call, which is too tight for cold-load on
  local 20B+ models — first-token latency runs 60–90s when a model
  has been evicted from GPU memory. Bumped both timeouts to 180s.
  Classifier timeouts (8s) stay tight on purpose so a slow gate
  fails fast and lets the main turn proceed. When a timeout does
  fire, the user-facing message is now timeout-specific ("LLM
  didn't respond in time — usually a cold model load. Try again in
  a few seconds.") instead of the generic "couldn't reach" copy.
- **Pod restart loop from over-tight liveness probes.** Default
  Kubernetes `timeoutSeconds: 1` was triggering on `/api/v1/health`
  whenever the event loop was briefly busy (LLM streaming, FTS
  backfill). Bumped both probes to `timeoutSeconds: 5` and the
  liveness probe to `failureThreshold: 5`. Validated in production:
  4 restarts in 41h vs. the prior ~18 restarts in 18h.

## [0.2.0-pre.9] — 2026-04-29

Efficiency redesign. Building on the type-discipline work in pre.8, this
release consolidates the largest remaining duplication patterns across
the orchestration core so that adding a new kind, gate, executor, or
classifier is a one-place change instead of a five-place change.

### Changed

- **Inbox card surface unified.** 12 nearly-identical action-request
  card components collapsed into one `ActionRequestCard` driven by a
  per-kind spec table. Adding a new action kind is now one entry in
  one switch, with an exhaustiveness guard. The freeform-alert-rule
  card now has the same KindBadge / severity / busy-state polish as
  every other card.
- **Ask orchestrator unified across transports.** The 9-gate ladder
  previously hand-stamped in both the sync and streaming Ask
  pipelines is now a single `ASK_GATES` table consumed by a shared
  `runAskGates` runner. New gates are one row, automatically wired
  into both transports; previously a new gate had to be inserted in
  two places in matching order.
- **Action-request executors consolidated.** The thirteen executor
  functions (launch / archive / edit / delete / alert-rule / etc.)
  now share `succeed`, `fail`, and `failExpired` helpers that bundle
  the conditional-update + notify + return triple they all do, plus
  a `runExecutor<K>` frame for the simple cases. Each executor's
  unique logic now reads at a glance.
- **Intent classifiers consolidated.** All eight intent detectors
  (launch / resume / session-action / template-CRUD / alert-rule /
  bulk-action / Q&A / add-project) now share a `classifyJson<T>`
  helper for the provider-fetch / spend-check / adapter-call / JSON-
  parse boilerplate. Each detector is now its system prompt plus a
  small parse lambda — the actual differences are immediately
  visible.
- **Ask message-meta unified.** One shared tagged-union parser
  (`parseAskMeta`) replaces three separate server encode/extract
  pairs and three separate frontend parsers; the AskPage chained-`&&`
  detection logic is gone.
- **Inbox kind metadata centralized.** One `KIND_META` table drives
  both the filter dropdown and the footer counters; missing kinds
  fail to compile. Closes a pre-existing bug where the footer was
  missing the `add_channel` counter.

### Fixed

- **Single canonical archive predicate.** `sessions.is_archived` is
  now the only source of truth for whether a session is archived;
  `status='archived'` is retained only for backward compat. A
  shared `isVisibleSession(s)` / `isArchivedSession(s)` helper pair
  replaces a mix of `isArchived = false` and `status !== 'archived'`
  filters scattered across the codebase. Idempotent DB backfill at
  startup converts any historical row with `status='archived'` to
  `is_archived = 1`. The Archive badge still flips immediately on
  archive click. Net effect: digest counts, the operator inbox,
  and Ask candidate resolution no longer leak archived-but-active
  sessions; the transcript-sync worker no longer wastes IO polling
  archived agents.

### Behind the scenes

- 24 files modified, 12 deleted, 3 added; **−1,821 LOC net**
  while tightening rather than loosening invariants.
- 612/612 tests pass; typecheck clean; 0 Biome errors.

## [0.2.0-pre.8] — 2026-04-28

A focused type-duplication remediation cycle. An external PR (#13) tried
to add a Cohere LLM adapter, which exposed that `ProviderKind` was
duplicated across 4 places with no compile-time enforcement: the PR
updated one and the other three would have silently rejected /
not-displayed the new value. A follow-up audit found **22 instances** of
this same anti-pattern. This release closes all 22 across four slices.

### Fixed

#### Comprehensive type-duplication audit (Slices TYPE-2a/b/c/d)

Established a uniform recipe applied across the codebase:

```ts
export const KNOWN_X_KINDS = ["a", "b", "c"] as const;
export type XKind = (typeof KNOWN_X_KINDS)[number];
```

Single source of truth in `src/shared/types.ts`. Server and client
re-export. Runtime allowlists become `KNOWN_X_KINDS.includes(...)`.
Label/color maps tightened from `Record<string, V>` to `Record<XKind,
V>` so missing keys fail to compile. UI dropdowns add `as const
satisfies` exhaustiveness checks.

**TYPE-2a** (10 fixes, 19 files): `ProviderKind`, `AgentType`,
`SessionStatus`, `SemanticStatus`, `ApprovalPolicy`, `SandboxMode`,
`AskMessageRole`, `WatcherPolicy`, `DecisionKind`, `HitlReplyKind`,
`ActionRequestKind` (converted from asserted-array to derived type).
Real bug exposed: `AgentTypeBadge.tsx` was indexing `AGENT_TYPE_LABELS`
with an arbitrary `string` prop — the tightened `Record<AgentType,
string>` rejected the access.

**TYPE-2b** (1 fix, 12 files): **`ManagedState`** — the highest-leverage
finding. Was plain `string` in the schema with 9 distinct values
stamped across 17+ supervisor producer sites; `getSessionMode`
silently returned `"observed"` for any unknown value. Promoted to a
typed union; `getSessionMode` rewritten as `Record<ManagedState,
SessionModeStyle>` so adding a new state to `MANAGED_STATES` requires
a Record entry — compile fails otherwise. Real bug exposed:
`intelligence-service.test.ts:83` was inserting a stale
`managedState: "running"` fixture with no producer; fixed to
`"managed"`.

**TYPE-2c** (3 fixes, 15 files): `AlertRuleType`,
`NotificationChannelKind`, `SessionMutationKind`. The
`action-requests-service.ts` `ruleTypeLabel` switch had a silent
`default:` that echoed the raw kind string into user-facing
notification text — replaced with an exhaustive `never` guard. Two
runtime allowlists (`inbox-service.ts` `validKinds` and
`action-requests-service.ts` channel kinds) collapsed onto the shared
const.

**TYPE-2d** (6 fixes, 33 files): `EventCategory` exhaustive switches
in `TimelineView.tsx` and `ai/context.ts` — the 7 `ai_*` event
categories were silently rendering as "Event" in the UI and being
dropped entirely from classifier context. Now explicit labels ("AI
Proposal", "AI HITL", "AI Continue", "AI Report", etc.) and one-line
context entries. `AskThreadOrigin` (44 inline `"web" | "telegram"`
literals across 14 files), `ActionRequestDecision` (12 inbox cards
+ 2 server compare sites), `WatcherRunTriggerKind`, `InboxKind`
(now `Extract<InboxWorkItem["kind"], …>` so removing one of the
session-scoped kinds cascades to snoozing), `LabsFlag`.

#### Why it matters

After these slices, adding a new value to any of these unions is a
**one-line change** in `src/shared/types.ts`. TypeScript chases every
consumer — runtime allowlist, UI dropdown, color map, switch
statement, executor branch. The PR #13 class of bug ("contributor
adds a kind in one place but the other 3 declarations silently
reject / drop / mis-render it") is structurally impossible.

### Test count

594 → 612 tests across 59 files. Sanity-check pattern used throughout:
temporarily remove a value from a `KNOWN_*` const, confirm tsc
cascades errors at every consumer, restore.

## [0.2.0-pre.7] — 2026-04-28

User-reported fix: fuzzy project-name matching in Ask. "create an agent
pulse session" (with a space) now correctly resolves to project
`agentpulse`.

### Fixed

- **Ask was failing exact-match resolution on stylistic name variants.**
  Two failures stacked: (1) the keyword gate in `launch-intent-detector.ts`
  used a whole-word regex like `\bagentpulse\b`, which "agent pulse"
  doesn't match, so the LLM classifier never ran and the message fell
  through to the generic Ask path; (2) every project-name resolver used
  exact equality (`toLowerCase()` equality or drizzle `eq()`), so even
  if the gate had passed, "agent pulse" !== "agentpulse" under any of
  them.

  New `src/server/services/projects/project-name-match.ts` adds a
  4-level cascade: exact case-sensitive → case-insensitive → normalized
  (lowercase + strip whitespace / dashes / underscores / dots / parens)
  → Levenshtein distance ≤ 2 typo, but **only when uniquely closest**.
  "Agent Pulse" / "agent-pulse" / "agent_pulse" / "Agent.Pulse" /
  "(agent pulse)" all normalize to `agentpulse` and match. Typos like
  "agnetpulse" resolve via Levenshtein. Two projects within distance 2
  of the candidate → no fuzzy match; the request falls through to
  `launch_needs_project` disambiguation so the user picks rather than
  AgentPulse guessing wrong. Names with fewer than 4 normalized chars
  don't get typo matching (over-matches short names).

  The gate, `parseLaunchIntentResponse`, and the `findProjectByName`
  helper used by edit / delete CRUD actions all route through the
  shared matcher. The classifier system prompt now also tells the LLM
  to normalize whitespace, dashes, and minor typos before emitting
  `projectName` — belt-and-braces; the gate + resolver fix is the real
  safety net.

  Resolved names always surface in the HITL approval card before any
  write, so fuzzy is never silently destructive.

### Test count

565 → 587 tests across 57 files.

## [0.2.0-pre.6] — 2026-04-28

Follow-up patch to the v0.2.0-pre.5 code-health remediation. The DB-1
slice surfaced a latent rollback bug; this release closes it everywhere.

### Fixed

- **Latent `db.transaction(async (tx) => …)` rollback bug at 4 call
  sites** (`control-actions.ts:341` `finalizeCleanupWorkArea`,
  `projects-service.ts:53` `resolveAllSessionsForProject`,
  `projects-service.ts:165` `updateProject` cwd-change branch,
  `projects-service.ts:260` `deleteProject`). drizzle's bun-sqlite
  `db.transaction()` is synchronous — an `async (tx) => …` callback
  returns a Promise immediately, so the BEGIN/COMMIT only brackets the
  sync portion of the callback, the COMMIT fires before any awaited
  statement settles, and a thrown error after an `await` boundary
  cannot roll back. Each site converted to a sync callback using
  `.run()` / `.all()`. Async work that legitimately belonged outside
  the tx (e.g. `bumpVersionAndReload()`) was already correctly placed
  and stayed put.

  Each conversion ships with a rollback parity test that attaches a
  temporary `BEFORE-INSERT/UPDATE/DELETE` trigger raising `ABORT` on
  the second write in the chain, then asserts the first write was
  rolled back. Verified by temporarily reverting each fix and
  confirming each test catches the autocommit (single-write tests
  don't expose the bug — all four use multi-write designs).

  After: `rg 'db\.transaction\(async' src/` returns 0 hits.

### Test count

561 → 565 tests across 56 files.

## [0.2.0-pre.5] — 2026-04-28

The "code-health remediation" cycle. A code-health audit (dexter) flagged
23 findings across persistence layer, type duplication, dead routes,
security/UX papercuts, and perf cache misses. This release works through
all 22 actionable findings (the 23rd, "zero tests," was dismissed as
factually wrong: 486 tests existed; now 561). Plus an auto-watcher
default for Ask-initiated sessions.

### Added

- **AI watcher auto-enables on Ask-initiated sessions.** When Ask
  launches a session, a watcher_configs row is attached at correlation
  time (enabled, ask_on_risk policy, default provider). Five silent
  skip branches keep this from ever failing a launch: not Ask-initiated,
  AI inactive, user opt-out, watcher already configured, no default
  provider. Settings toggle "Auto-enable on Ask-initiated sessions"
  (default true) below the kill-switch row.
- **`bun test` is now discoverable.** New `test` and `test:watch` npm
  scripts, plus a `TESTING.md` at repo root explaining the colocated
  `*.test.ts` convention. Adds the three signals an auditor scans for
  so future code-health audits don't miss the test suite. (META-1.)

### Fixed

#### Persistence layer (DB-1, DELETE-RENAME-1)

- **`ON DELETE CASCADE` on every child of `sessions`.** Seven tables
  (`events`, `managed_sessions`, `control_actions`, `watcher_proposals`,
  `ai_hitl_requests`, `ai_watcher_runs`, `watcher_configs`) had FKs
  declared without cascade, so `DELETE /api/v1/sessions/:id` was
  leaving orphan rows in every one of them. New migration rebuilds each
  table with `ON DELETE CASCADE` via the documented SQLite
  CREATE-INSERT-DROP-RENAME dance. Idempotent: tables already at
  CASCADE skip the rebuild. C-2, H-5.
- **`initializeDatabase()` no longer opens a second SQLite handle.**
  The boot path was racing the module-level production handle.
  Migrations now run on the shared handle by default. C-1.
- **`DELETE /sessions/:id` is now transactional** with a sync callback.
  Cascade does the heavy lifting; the explicit events delete is kept
  as belt-and-braces for older DBs. M-10.
- **`PUT /sessions/:id/rename` extracted to `renameSession()`** in
  session-tracker. Both the `sessions` and `managed_sessions` updates
  are wrapped in a sync `db.transaction(...)` — a partial failure
  rolls back. Note: drizzle bun-sqlite transactions are sync; async
  callbacks silently break rollback. M-2.

#### AI control plane (AI-EVT-1, TYPE-1)

- **`emitAiEvent` requires explicit `source` parameter.** Was hardcoded
  `"observed_hook"` for every AI-emitted event, contaminating the
  authority-based deduplication in `event-processor.ts`. Updated 20
  call sites: `"managed_control"` for watcher emissions, `"observed_hook"`
  for HITL response paths (kept correctly). C-3.
- **`emitAiEvent` now routes through `insertNormalizedEvents`** instead
  of inserting directly. AI events get the same dedup window, authority
  resolution, and FTS5 trigger discipline as observed events. M-4.
- **`ai-events.ts` is now single-responsibility.** `stampWatcherState` /
  `stampUserPrompt` moved to `managed-session-state.ts` (they write to
  `sessions` columns, that's its job). `loadRecentEvents` moved to
  `ai/event-queries.ts`. M-7.
- **`InboxWorkItem` (14-variant discriminated union) lives in
  `src/shared/types.ts`** — no longer duplicated server↔client. **Real
  bug surfaced by unification:** the server has been emitting
  `action_create_freeform_alert_rule` since the freeform alert work,
  but the client switch had no case for it (silently rendered
  undefined). Added the missing case. Promoted `Record<string, unknown>`
  template/launchSpec slots to `SessionTemplateInput` / `LaunchSpec`,
  removed 4 unsafe casts that were papering over the weakened types.
  Drift is now caught at build time via a bidirectional exhaustiveness
  test. H-4.
- **`ActionRequestPayload` is a typed discriminated union.** Replaced
  every `as unknown as <T>` cast in `inbox-service.ts` (13 sites) and
  `action-requests-service.ts` with `narrowPayload<K>(req, k)`. **Real
  bug surfaced:** `add_channel`'s payload had a `kind` field that
  collided with the row-level discriminant — renamed to `channelKind`.
  M-5.

#### Security / settings (SETTINGS-1, H-7)

- **Generic `PUT /settings` rejects protected keys.** Was accepting any
  `{key, value}` from any authenticated user, bypassing the AI
  build-gate. New `upsertSetting()` service throws
  `ProtectedSettingError` on `ai.*`, `vectorSearch.*`, and
  `telegram:credentials`. Generic endpoint returns 403; dedicated
  `/ai/status` and `/ai/vector-search/status` pass `allowProtected:
  true`. H-8, M-6.
- **Startup warning when `DISABLE_AUTH=true` + `HOST=0.0.0.0`.** Local
  dev mode bound to all network interfaces is a fully open mutation
  API; now `console.warn`s prominently at boot. H-7.

#### Performance (CACHE-1, PERF-1)

- **AI feature flags cached** with a 5s TTL.
  `requireAiActive(c)` was issuing 3 settings reads per AI-mutation
  request and once per alert-rule sweep iteration. Cache invalidates
  on writes through `upsertSetting` so operator flips propagate
  immediately. M-8.
- **Telegram credentials cached** with a 60s TTL gate (was indefinite —
  multi-process drift never reflected). H-3.
- **Project cache mutation contract** locked down by a new test —
  `createProject` / `updateProject` / `deleteProject` must call
  `bumpVersionAndReload`. (Audit confirmed all three already do; the
  test prevents future regressions.) H-3.
- **`intelligenceForSessions` now does 4 queries instead of 600.** The
  batch endpoint (cap 200 ids) was looping per-id, doing 3 sequential
  reads each — up to 600 reads under a single SQLite writer lock. Now
  bulk-loaded via `inArray` + a window function for top-N events per
  session. Parity test seeds 50 sessions across mixed scenarios and
  asserts identical results to the per-session path. H-6.

#### Migration hardening (MIGR-HARDENING-1)

- **Migration loop no longer swallows real errors.** Whitelisted three
  idempotent patterns (`/duplicate column name/i`, `/already exists/i`,
  `/index .+ already exists/i`) plus the unchanged lock-retry path.
  Anything else re-throws with the original message and `cause`. A
  truly broken migration no longer silently passes. M-1.
- **`DATABASE_URL=postgres://...` now fails fast at boot** with a clear
  message. The silent fallback to SQLite has been documented as
  "supported" but unimplemented for too long. CLAUDE.md updated:
  "SQLite only today; PostgreSQL support is not implemented." H-2.
- **Startup banner reads version from `package.json`.** Was a hardcoded
  `v0.2.0-pre.2` string literal that drifted with every release. L-1.
- **Deduplicated import in `index.ts`.** L-2.

#### Cleanups (CLEANUP-1, SEARCH-1)

- **Telegram `sendMessage` deduplicated.** Three places constructed
  `fetch("https://api.telegram.org/bot...")` inline. New
  `sendTelegramMessage(botToken, chatId, text, opts?)` in
  `channels/telegram.ts` includes the 4096-char chunk splitter. M-3.
- **Removed `GET /api/v1/sessions/search`.** Hand-written LIKE-based
  route was redundant with the FTS5 `/search` backend, included an N+1
  hydration loop, and had a route-ordering hazard with
  `/sessions/:sessionId`. The FTS endpoint has been the live path for
  a while. H-1, L-3.
- **`parseDate` exported from `web/lib/utils.ts`.** CLAUDE.md said to
  use it; it wasn't exported. M-9.
- **Removed dead `_HIGH_SEVERITY_HEALTH` constant.** L-4.
- **Action-request `kind` validation.** Schema comment refreshed (was
  "launch_request is the only kind in v1"; now lists all 13). Runtime
  gate in `createActionRequest()` throws on unknown kind. L-5.

### Test count

486 → 561 tests across 55 files. Every slice ships with regression
tests; no behavioral change went un-locked-down.

## [0.2.0-pre.4] — 2026-04-27

The "AI-initiated launches with workspace scaffolding + git clone"
cycle. Ask now answers requests like "create a plan for X" or "clone
github.com/foo/bar and start working on it" by walking the user
through project disambiguation, scaffolding a fresh workspace, or
cloning a repo — all gated behind an approval card and capability
checks against connected supervisors. Plus a Codex thread-name
roundtrip and an Authentik fix.

### Added

#### AI task-initiated launches (Slices 1–4)

- **Broader Ask launch-intent gate.** Classifier promoted from a
  narrow "open a session" matcher to a structured intent emitter
  (`{displayName, taskBrief, cloneSpec}`). The verb list now
  includes `create`, `make`, `write`, `draft`, `build`, `fix`,
  `add`, `refactor`, `plan`, `run`, `clone`, `check out`, …, and a
  second-pass `TASK_FLAVOR_PHRASES` gate catches "a plan", "the
  failing tests", `github.com/`, `gitlab.com/`. Defensive parsing
  drops malformed sub-fields rather than failing the whole intent.
- **AI provenance on launched sessions.** Launches initiated from an
  Ask thread persist `aiInitiated: true` and the originating
  `askThreadId` in `launch_requests.metadata`, copied into
  `sessions.metadata` at correlation time
  (`applyLaunchProvenanceToSession`). The session card renders a
  Wand2 glyph in the name chip; `SessionHeader` shows a `← from
  Ask` link back to the originating thread. New
  `LaunchIntent` variants: `none | classifier_failed | launch |
  launch_needs_project | add_project`.
- **Task-derived session names.** When the classifier returns a
  `displayName`, the launch path renames the correlated session at
  ingest using `applyDesiredDisplayName`. Adjective-noun fallback
  (`brave-falcon`) is preserved when no displayName is provided or
  the candidate fails the slug pattern. Slugifier kebab-cases,
  caps at 4 words / 40 chars, with collision suffixing
  (`-2`, `-3`, …).
- **Disambiguation flow when no project is named.** If the user
  asks "create a plan" without naming a project, Ask responds with
  a fenced `ask-message-meta` payload (kind `project_picker`)
  listing the candidate projects plus a path-input fallback and a
  "Scaffold a fresh workspace" CTA (gated on supervisor
  capability). New `ai_pending_project_drafts.kind` discriminator
  ("add_project" | "scaffold" | "clone") and `pendingScaffold` /
  `pendingClone` fields on `LaunchDisambiguationDraftFields`. The
  picker survives across turns until the user picks, types
  `cancel`, or hits the retry cap.

#### AI-driven workspace scaffolding (Slice 5)

- **`scratch` project lifecycle.** New project tag pair —
  `scratch` (this is a one-shot workspace) and `ai-initiated`
  (created by an Ask flow, not a manual "Add project" click). The
  `/projects` page gains a Show-scratch toggle (default off, persisted
  via `ui-prefs-store.showScratch`) so the registry stays clean of
  one-shot workspaces. Scratch cards render with a dashed amber
  border + "scratch" chip. When `scratch` *and* `ai-initiated` are
  both set, the trash icon becomes a `CleanupWorkareaModal` —
  type-`delete` confirmation, runs `rm -rf` on the directory,
  removes the project, and bulk-deletes attached sessions.
  Confirm UI is disabled while submitting and re-enables on error.
- **Workspace settings infrastructure** (`/settings`,
  WorkspacesPanel). Trusted roots (default `~/dev`,
  `~/Documents/dev`, `~/Projects`), trusted-path symlink
  trajectory check (handles macOS `/var` → `/private/var` aliases
  legitimately), default git-init flag, default seed `CLAUDE.md`
  template with token substitution (`{{taskSummary}}`,
  `{{taskSlug}}`; unknown tokens preserved verbatim). Settings now
  nested under `{ workspace: {...}, gitClone: {...} }`.
- **`prelaunchActions` discriminated union on `LaunchSpec`.** New
  optional top-level field (not nested in `providerConfig`)
  carrying actions of kind `scaffold_workarea` or `clone_repo`.
  Capability negotiation: each supervisor advertises a
  `capabilitySchemaVersion` plus boolean feature flags
  (`can_run_prelaunch_actions`, `can_scaffold_workarea`,
  `can_clone_repo`, `can_cleanup_workarea`, etc.). The server
  filters supervisor candidates by required action kind in
  `supervisorSupportsPrelaunch` *before* the
  `validateAgainstSupervisor` loop — the Ask-time CTA gate uses
  the same predicate, so users never see a CTA the host can't
  fulfill.
- **Pure `scaffoldWorkArea` helper.** Idempotent: existing-empty
  directory is OK; existing-non-empty directory rejects with
  `path_not_empty`; SHA-256 verification on seed `CLAUDE.md` (skip
  with warn on SHA mismatch). Symlink-rejection traversal walks
  every component up to the deepest existing ancestor and confirms
  the realpath is on a trusted trajectory.
- **Supervisor handler.** `runPrelaunchActionsForLaunch` invoked at
  the dispatch-launch boundary (both Codex-managed and
  Claude-Code paths). `PrelaunchError` carries a typed
  `PrelaunchErrorCode` (`path_not_absolute`,
  `path_traversal_rejected`, `path_outside_trusted_roots`,
  `symlink_rejected`, `path_not_empty`, `permission_denied`,
  `disk_full`, `git_init_failed`, `claude_md_write_failed`,
  `claude_md_sha_mismatch`, …) so the UI can render actionable
  error copy.
- **Wired `new` keyword in disambiguation.** Picking "Scaffold a
  fresh workspace" walks the user through path confirmation
  (`AskWorkspaceScaffolder` panel: shows resolved path, host,
  defaults; flips to error states for symlink rejection / path
  not empty / permission denied with focus management).
  Confirmation calls back through the Ask composer, the launch
  dispatches with `prelaunchActions: [{ kind:
  "scaffold_workarea", … }]`, and on success the new project is
  registered as scratch + ai-initiated.

#### AI-driven git clone (Slice 6)

- **Clone settings.** Per-tenant defaults under `gitClone.*`:
  `allowSshUrls` (default true), `allowLocalUrls` (default false),
  `defaultDepth` (null = full history), `timeoutSeconds`
  (30–3600). Surfaced in WorkspacesPanel.
- **`clone_repo` PrelaunchAction.** Pure `cloneRepo` helper plus
  URL canonicalization (trailing-slash strip, host lowercase,
  SCP-form preserved) and policy validation
  (`clone_url_invalid`, `clone_scheme_disallowed`,
  `clone_credentials_in_url`). Idempotency rule: an existing
  target directory whose `git config remote.origin.url` matches
  the canonicalized clone URL counts as a hit and skips the
  clone. Stderr classifier maps git failure output to typed
  codes (`auth`, `not-found`, `dns`, `disk-full`, …).
- **Supervisor handler.** `executeCloneRepo` runs `git clone` with
  `GIT_TERMINAL_PROMPT=0` (so credential prompts can't hang the
  supervisor), `AbortSignal.timeout` enforcing the configured
  timeout, optional `--branch` and `--depth`, and cleanup-on-
  partial-failure (only `rm -rf` if the handler created the
  directory).
- **Cloner UI** (`AskWorkspaceCloner`). Sibling component to the
  scaffolder. Renders URL (collapsible `<details>` for long URLs),
  destination, branch, depth, and a "More options" disclosure for
  branch / depth overrides. Error code → human copy + focus
  mapping: `clone_url_invalid` focuses the branch input and
  auto-expands More options; `clone_target_exists` focuses the
  custom-path field; `clone_scheme_disallowed` surfaces a Settings
  link. Slow-clone hint is suppressed when `depth === 1`.
  Telegram-origin renders the branch as read-only.
- **`cloneSpec` routing in `ask-service.ts`.** When the classifier
  returns a `cloneSpec`, the cloneSpec branch fires after the
  pending-draft check but before the regular launch path (sync
  and streaming paths both covered). `pendingClone` and
  `pendingScaffold` are mutually exclusive — handling a clone
  intent clears any prior scaffold draft.

#### Codex thread name roundtrip

- **AgentPulse → Codex.** When AgentPulse renames a session, the
  display name is pushed into Codex's local
  `session_index.jsonl` so `codex resume` and the Codex TUI status
  line show the same name AgentPulse displays.
- **Codex → AgentPulse.** When Codex renames a thread (e.g. via
  `/rename`), the new title is synced back into AgentPulse as the
  session displayName.

### Fixed

- **Authentik forwardauth + API keys.** Hook ingestion requests
  carrying a valid AgentPulse API key now bypass the Authentik
  forwardauth challenge so relays and CLI hooks don't get
  redirected to a login page.



The "projects + Ask command surface" release. Sessions now belong to
first-class projects, templates inherit project defaults with
per-field overrides, and Ask becomes a full command line for the
dashboard — searching, summarizing, launching, editing, and watching,
all through one approval pipeline. No breaking changes.

### Added

#### Projects registry — first-class concept

- New `projects` table with name, cwd, optional GitHub URL, and
  default agentType / model / launchMode. Sessions get a nullable
  `project_id` FK that auto-resolves on event ingest via
  longest-prefix cwd match (path-segment-aware so `/foo/bar`
  doesn't match `/foo/barbaz`). An in-process cache loaded eagerly
  at boot keeps resolution off the DB hot path.
- New `/projects` UI with create / edit / delete drawer, badges
  on `SessionCard` and `SessionDetailPage` header, and a Project
  filter on the dashboard. Endpoints: `GET/POST /api/v1/projects`,
  `GET/PUT/DELETE /api/v1/projects/:id`,
  `GET /api/v1/projects/:id/sessions`.
- One-shot boot backfill stamps `project_id` on pre-existing
  sessions whose cwd matches an existing project — no manual
  re-resolution needed.

#### Template ↔ project linkage with live inheritance

- New `session_templates.project_id` FK + a
  `template_project_overrides` JSON sentinel so individual fields
  can be overridden without making `agentType` / `cwd` columns
  nullable. Project values flow live: change the project's
  `defaultAgentType` and every linked template renders the new
  value on next read. Override semantics: stored value wins where
  the user explicitly overrode, project value fills the rest.
- Templates list endpoint resolves project values via a single
  IN-batch query so resolution stays O(1) extra queries no matter
  the list size.
- Deleting a project nulls `session_templates.project_id` AND
  `sessions.project_id` AND removes the project row in one
  Drizzle transaction. A partial failure rolls all three back.
- Auto-create-project on template save: if a template is saved
  without an explicit `projectId`, the server finds a project at
  the template's cwd or creates a new one (basename-derived name,
  numeric suffix on collision). The dropdown's first option now
  reads "Auto (match by directory)" to communicate the new
  default behavior.

#### AI Ask — read-only patterns (no approval, no mutation)

- **NL session search.** "show me failed sessions",
  "stuck sessions", "find sessions about auth on agentpulse" —
  heuristic keyword gate (no LLM), pure-synchronous filter
  derivation for status / time / project, FTS query with `mode:
  "or"` and a direct-query fallback when the user message is
  all filter words. Each hit is enriched with status + agentType
  via a single batched session lookup.
- **Cross-cutting digest.** "what happened today",
  "give me a digest" — wraps the existing `buildDigest` service
  with a 5s `Promise.race` timeout and a "still loading" footer
  for instances with many live sessions whose intelligence
  classifiers are slow.
- **Per-session Q&A.** "summarize session X", "why did session Y
  fail" — bounded transcript (10k-token tail-truncated, oldest
  events dropped, provenance footer in every reply), spend-cap
  preflight + postflight, response cache keyed on
  `(sessionId, sha256(normalizedQuestion))` invalidated by new
  events. New `ai_qa_cache` table; sweep purges expired rows.

#### AI Ask — mutations through `ai_action_requests` approval

- New `ai_action_requests` table with kinds: `launch_request`,
  `add_project`, `session_stop`, `session_archive`,
  `session_delete`, `edit_project`, `delete_project`,
  `edit_template`, `delete_template`, `add_channel`,
  `create_alert_rule`, `create_freeform_alert_rule`,
  `bulk_session_action`. Atomic claim via conditional UPDATE
  (`awaiting_reply → applying`) prevents double-execution on
  concurrent web + Telegram approvals; `applying → applied /
  failed / expired` lifecycle with `failure_reason`.
- **AI-initiated session launches.** "open a Claude session for
  agentpulse" — keyword gate + LLM classifier resolve project
  and mode, validate against connected supervisors via pure
  helpers (`pickFirstCapableSupervisor`, `buildLaunchSpec`
  extracted from existing impure code), then create an
  approval card. On approve the executor re-validates the
  supervisor and dispatches through the existing `/launches`
  pipeline. Reroute path rebuilds the launch spec when the
  originally-validated host is gone.
- **AI-driven add-project (multi-turn drafting).** "add a
  project myapp at /tmp/myapp" — new
  `ai_pending_project_drafts` table holds in-flight drafts
  keyed on `ask_thread_id`. The AI walks the user through
  numbered questions for missing fields one turn at a time;
  parsing each reply is pure synchronous so continuation
  turns make no LLM call. `cancel`/`abort`/`stop drafting`/
  `never mind` aborts a draft from any question; retry cap
  of 3 per field expires the draft cleanly.
- **Quick session actions.** Pin / note / rename run direct
  with the resolved session name embedded in the reply for
  verification; stop / archive / delete go through approval.
  Notes append now (existing notes preserved with `\n`
  separator); rename replies include an explicit undo hint.
  Stop pre-flight rejects hook-only sessions before creating
  an action_request — `queueStopAction` only works on
  managed sessions.
- **Resume / continue with a new prompt.** "continue
  brave-falcon with: refactor the auth module" — builds a new
  managed launch inheriting the parent session's cwd /
  agentType / model with the user's text as `taskPrompt`.
  Reuses the existing `launch_request` kind; the inbox card
  reads `payload.parentSessionId` and renders "Resume of
  *parentName*" when present so approvers see the resume
  context instead of a generic "New launch" title.
- **Edit / delete project + template via Ask.** Four new
  action_request kinds. Delete cards include affected-template
  and affected-session counts so the approver sees the blast
  radius. Project deletion still uses the transactional
  cleanup so linked templates and sessions are nulled
  atomically.
- **Notification channel setup via Ask.** "set up a Telegram
  channel called personal" — heuristic kind detection
  (`telegram` / `webhook` / `email`); the executor calls
  `createPendingChannel` and sends per-kind enrollment
  instructions back through `notifyOriginUser`.
- **Bulk session operations.** "archive all completed
  sessions on agentpulse" — classifier picks one of two
  resolution strategies (attribute-based SQL or hint-based
  FTS). Pre-flight excludes incompatible targets per action
  (stop excludes hook-only; delete excludes active sessions);
  cap at 50 targets, 20-name preview with "+N more" footer.
  Per-target try/catch keeps a single failure from poisoning
  the rest of the batch; outcome summary message reports
  per-target results.

#### Project-level watcher alert rules

- New `project_alert_rules` table with `REFERENCES projects(id)
  ON DELETE CASCADE`, plus `project_alert_rule_fires` for
  de-bounce. Rule types: `status_failed`, `status_completed`,
  `status_stuck`, `no_activity_minutes`, `freeform_match`.
  `WatcherRunner` gains a 60-second sweep with re-entry guard
  (`alertSweepBusy` flag matching the `RunLeaser` precedent);
  evaluation extracted to `alert-rule-evaluator.ts`.
- **First-run backfill** at rule creation inserts fire rows for
  every session that already matches the rule's predicate, with
  no notification dispatched. Without this, a freshly-created
  `status_stuck` rule on a project with thirty already-stuck
  sessions would notification-storm the user.
- **Freeform watcher rules.** Natural-language conditions like
  "alert when the agent mentions a security concern" run a small
  yes/no LLM classifier per qualifying event. Per-rule daily
  token budget stored on the rule row, atomic daily reset via
  SQL `CASE` so a process restart can't read a stale zero,
  per-rule `last_evaluated_event_id` cursor + 100-event-per-sweep
  cap so a backlog can't blow the budget in one tick. Sample rate
  with cursor advance before sampling so 0.5 still bounds work.
  Spend recorded only on successful classification.

#### Search highlight + event-context

- Search-result event hits now scroll the activity timeline to
  the matching event and apply a 2.2s amber flash. A `useRef`
  guard ensures the flash fires exactly once per
  `(sessionId, eventId)` pair even as new events stream in via
  WebSocket; the ref also marks 404 / network failures as
  terminal so the effect can't loop on deleted events.
- New `GET /api/v1/sessions/:sessionId/events/:eventId/context?around=N`
  endpoint returns the target event ± a window (default 20, max
  100). Used by the frontend to splice older events into the
  timeline state when the search hit references an event outside
  the loaded window.

#### Telemetry classification + diagnostics

- Telemetry pings now include an `install_class` field
  (`production` / `self_hosted_real` / `dev` / `test` / `ci`)
  inferred from build channel, with explicit overrides via
  `AGENTPULSE_TELEMETRY_MODE` and `AGENTPULSE_TELEMETRY_TEST=1`.
  Local and CI runs no longer pollute real-world install counts.
- Added a `first_boot` vs `heartbeat` event_kind so the homepage
  adoption number can show distinct installs vs activity.
- New `GET /api/v1/settings/telemetry/status` returns last-attempt
  diagnostics; `POST /api/v1/settings/telemetry/ping` triggers an
  immediate send. Both gated by `requireAuth`.

### Changed

- `resolveActionRequest` dispatches via a `KIND_EXECUTORS`
  registry object instead of an if-chain. Each new action kind is
  a one-line registry entry; an unsupported kind fails cleanly
  with `Unsupported action kind: <kind>`.
- Inbox card rendering split into per-kind components under
  `src/web/components/inbox/`. The dispatch is a single
  exhaustive `switch` on `item.kind` so TypeScript flags any
  missing case at compile time.
- `decideActionRequest` route now labels failures by action kind
  ("Project edit failed: …", "Bulk session action failed: …",
  "Freeform alert rule failed: …") instead of always saying
  "Launch failed: …". The 422 / 409 split distinguishes terminal
  failure during this approval (expired / failed) from a real
  race-lost (another approval claimed first).
- `evaluateAlertRules` extracted from `event-processor.ts` into a
  dedicated `alert-rule-evaluator.ts` so the four rule-type
  evaluators share one home with the shared
  `dispatchAlertRuleNotification` helper.
- `resolveSession` extracted from `ask-session-action-handler.ts`
  to a shared `ask-resolver.ts` so Slice B's Q&A handler and
  Slice C's bulk handler can use the same FTS-backed
  ambiguity-protocol session picker without depending on the
  session-action handler.
- `sendTelegramActionRequest` extracted from
  `ask-launch-handler.ts` into `telegram-helpers.ts` since four
  handlers now need it.
- `updateTemplate` and `deleteTemplate` extracted from inline
  route logic into a `templates-service.ts` module so the new
  edit / delete executors can call service functions instead of
  duplicating route logic.
- Ask `runAskTurn` chain now processes intent gates in this
  order: open-draft continuation → digest gate → search gate →
  add-project gate → session-action gate → resume gate → CRUD
  gate → channel gate → alert-rule gate → bulk gate → launch
  gate → normal LLM completion. Multi-turn drafting always wins
  over a fresh intent on the same thread.
- `SearchFilters.sessionStatus` now accepts `"failed"`. Closes a
  previously-undocumented gap where `failed` was a valid
  `Session.status` value but couldn't be filtered against in
  the search UI or NL search resolver.
- `sessions` table gains a `is_archived` boolean column,
  orthogonal to `status` so a failed or completed session can be
  archived without losing its terminal status. The new
  `PUT /api/v1/sessions/:id/archive` route flips this flag; the
  CLAUDE.md route reference is now backed by an actual handler.
- `launch_requests` table gains a nullable `parent_session_id`
  column for traceability of resume launches. The launch
  pipeline does not read it; future "session tree" UI will.
- `CreateActionRequestInput.kind` widened to the full eleven
  kinds the plan introduces, in one schema-less union edit, so
  each new slice's executor branch fails compilation cleanly
  until its handler lands.
- `notes` semantics for the AI's add-note path are now append
  (read existing, concat with `\n`, write back) so the AI can't
  silently destroy prior notes. The direct
  `PUT /sessions/:id/notes` route is unchanged (full replace);
  this only differs in the `add_note` Ask path.
- Local OpenAI-compatible providers (Ollama, vLLM, llama.cpp)
  now receive `reasoning_effort: "none"` on classifier calls so
  qwen3 and similar reasoning models return clean JSON instead
  of burying the response in chain-of-thought. The existing
  `think: false` and `chat_template_kwargs.enable_thinking:
  false` flags were silently dropped by Ollama's
  `/v1/chat/completions` endpoint — kept for back-compat but
  `reasoning_effort` is what does the work. Anthropic / OpenAI /
  Google / OpenRouter providers receive the prompt unchanged.

### Fixed

- **Default-projectId stamping race.** `bumpVersion()` originally
  fired the cache reload as `void reloadCache()` — non-blocking.
  `createProject` immediately fed `getCachedProjects()` into
  `resolveAllSessionsForProject`, so a freshly-created project
  could miss its own session-stamp pass and leave matching
  sessions unstamped until the next event-ingest. Now
  `bumpVersionAndReload` awaits the reload before returning.
- **Search-highlight context fetch could loop on deleted events.**
  When the target event id no longer existed (`404` from the
  context endpoint), the effect's `loadingContext` flip retriggered
  the same fetch on the next render — infinite 404s. The catch
  branch now marks `(sessionId, eventId)` as terminal in
  `flashedRef` so the early-return chain short-circuits the
  effect on subsequent re-runs.
- **Misleading "race_lost" message** when a `/decide` call's own
  approval transitioned the action_request to `expired` or
  `failed` during execution. The route conflated genuine race
  losses with terminal-during-this-attempt outcomes. The resolver
  now returns a discriminated `ResolveResult` and the route
  branches on `reason` — race-lost is 409, terminal failure is
  422 with the real reason.
- **`sessions.status = "failed"` was never written.** The value
  existed in the type union and schema comment but had no
  producer in the codebase. Launch dispatch now invokes
  `markSessionFailed` when a launch transitions to failed —
  required before the `status_failed` alert rule could fire on
  anything.
- **Periodic alert-rule sweep had no re-entry guard.** A slow
  sweep (50 sessions × Telegram round-trip) overlapping with
  the next 60s tick could produce two concurrent Telegram
  messages for the same rule/session before the UNIQUE
  constraint stopped the second DB insert. Added an
  `alertSweepBusy` flag matching the `RunLeaser` precedent.
- **`no_activity_minutes` filter missed idle-but-not-stopped
  sessions.** Original spec used `isWorking = true` which
  doesn't catch sessions that emitted `Stop` but haven't
  started a new task. Filter now uses `endedAt IS NULL`.
- **Daily token-budget reset for freeform rules was a
  read-modify-write race.** A process restart mid-day could
  re-read a stale `0` from the previous reset and classify
  events that should have been blocked. Reset is now an atomic
  SQL `CASE` UPDATE per row so concurrent processes can't
  diverge.
- **Spend counter incremented on LLM errors.** Freeform-rule
  classification now records spend only on successful
  classification — `classifyFreeformCondition` returns a
  discriminated `ClassifyResult` and the caller skips spend
  recording on the error path.
- **Telegram approve-callback identifier mismatch fixed in the
  add-project flow.** Action_requests now persist
  `notification_channels.id` (UUID) on the `channelId` column,
  not the raw Telegram chat id; inbound callbacks look up the
  channel by chat id and match on the persisted UUID — same
  pattern HITL already uses.
- **Lint formatter drift on telemetry classification commit**
  fixed before the merge so the project's `bun run check`
  stays at zero errors.


## [0.2.0-pre.2] — 2026-04-25

The "find any past conversation" release. Three new layers stack on
top of session state so Ask actually works across compaction
boundaries and across past completed work — full-text first, then
LLM query expansion, then optional vector embeddings for true
semantic recall. No breaking changes.

### Added

#### Full-text search (`/search`)

- New SQLite FTS5 backend behind a `SearchBackend` interface so a
  Postgres `tsvector` impl can slot in later without changing
  routes or UI. Two virtual tables (sessions + events), porter +
  unicode61 tokenizer, BM25 ranking normalized to 0..1.
- Triggers on `INSERT`/`UPDATE`/`DELETE` of `sessions` and
  `events` keep both indexes in sync. Event indexing filters to
  meaningful types (`UserPromptSubmit`, `AssistantMessage`,
  `Stop`, `TaskCreated`/`TaskCompleted`, `SubagentStop`,
  `SessionEnd`, `AiProposal`, `AiReport`, `AiHitlRequest`).
- Boot-time backfill detects row-count divergence between source
  tables and FTS and re-indexes the gap in a single transaction —
  upgrades from 0.2.0-pre.1 light up retroactively without manual
  rebuild.
- Query escaping: tokens are phrase-quoted before MATCH so inputs
  with `-`, `:`, `(`, etc. don't get parsed as FTS5 operators.
  New `mode: "and" | "or"` filter — AND default for the search
  box, OR for programmatic callers.
- New `/search` page with URL-stateful filter UI (agentType,
  status, eventType, kind), `<mark>`-highlighted snippets, links
  back to the originating session and event.
- New `GET /api/v1/search` and `POST /api/v1/search/rebuild`.

#### Semantic Ask (LLM query expansion)

- Pluggable `SemanticEnricher` interface returning `extraTerms`
  (lexical synonyms) and `directHits` (sessionId → score). Vector
  enrichment populates the latter, leaves the former empty;
  `LlmQueryExpander` does the inverse.
- `LlmQueryExpander` calls the default LLM provider with a tight
  prompt asking for 5–10 comma-separated synonym terms. Output
  parser tolerates chatty preamble, numbered lists, quotes, and
  unclosed `<think>` blocks. Caps at 15 deduped terms.
- New `CompositeEnricher` runs multiple enrichers in parallel and
  unions their results — so vector + LLM expansion compose
  cleanly when both are configured. One enricher failing doesn't
  poison the other.
- Ask resolver now folds the enricher's `extraTerms` and
  `directHits` into its FTS query and pool extension. `keen-worm`
  (or whatever your "I worked on coupling for two days" session
  is) finally surfaces even when the user's question paraphrases
  rather than quotes the original work.
- Ask context builder pulls each session's **top FTS-matching
  events**, not just the most-recent tail, so the LLM sees the
  evidence that earned each session a spot in the candidate list.

#### Vector search — install-time-optional, AI-gated

- New `AGENTPULSE_VECTOR_SEARCH=true` build flag (off by default,
  zero overhead unset). When set, creates an `event_embeddings`
  table (event_id PK, model, dim, vector BLOB), a delete-cascade
  trigger, and the Settings → AI → Vector search subsection.
- `EmbeddingAdapter` interface with an `OllamaEmbeddingAdapter`
  implementation (uses `/api/embed` batched, falls back to legacy
  `/api/embeddings` per-input on older Ollama versions). Strips a
  trailing `/v1` from the LLM provider's baseUrl so the OpenAI-
  compatible chat URL works as the embedding host without
  reconfiguration.
- Default embedding model **`mxbai-embed-large`** (335M params,
  1024-dim, top-5 MTEB English in its weight class, ~30–60ms per
  embed). Switchable in Settings to **`qwen3-embedding:8b`**
  (8B, 4096-dim, top-tier MTEB, ~200–500ms per embed) for
  installs with the headroom.
- Ingest hooks fire-and-forget `embedEvent(id)` from the session
  bus listener — adds zero latency to the hook hot path. Boot-
  time backfill kicks off a background task when row counts
  diverge and reports progress through the Settings UI.
- New `VectorEmbeddingEnricher` brute-force scans event vectors
  for the active model, computes cosine similarity, aggregates
  per-session as `max + log1p(count) × 0.05`. Filters out hits
  below a 0.4 floor (typical noise threshold for unit-normalized
  retrieval models). Sub-100ms over ~10K vectors; sqlite-vss can
  slot in around 100K events.
- Settings UI: enable toggle, model picker (datalist with
  recommended models + hints), live-polling indexing progress
  bar, "Re-index now" button.
- Endpoints: `GET/PUT /api/v1/ai/vector-search/status`,
  `POST /api/v1/ai/vector-search/rebuild`.

#### Other additions

- Resolver tests (#10, merged via #11 from @mvanhorn) — stopword
  filtering, multi-keyword ranking, tie-break ordering,
  archived-session exclusion, explicit-id order preservation.
- Kustomize base + overlay pattern (`deploy/k8s/kustomization.yaml`,
  `deploy/README-kustomize.md`). Environment-specific overlays
  go under gitignored `deploy/k8s-*/` so private values
  (registry, hostnames, TLS secret) never leak into the OSS
  base. Full apply flow: `kubectl apply -k deploy/k8s-<name>/`.

### Changed

- `fetchSessionsById(ids)` returns rows in the caller's input
  order instead of SQLite rowid order. Internal callers don't
  rely on ordering; external importers can now trust the result
  to match the input list.
- Ask resolver no longer excludes completed sessions when FTS
  surfaces them. "Find a session where I worked on X" was always
  going to be about past finished work; the active-only filter
  hid the right answer.
- FTS-surfaced session ranking now uses
  `max(score) + log1p(count) × 0.1` per session, not just max.
  BM25 penalizes high-frequency documents; a session *about* the
  topic (many moderate hits) was losing to one with a single
  rare-term bullseye.
- LLM provider's openai-compatible adapter:
  - Adds `think: false` (Ollama ≥0.7) and
    `chat_template_kwargs.enable_thinking: false` (vLLM/SGLang)
    to suppress reasoning blocks that consumed the entire output
    window without producing the answer.
  - Falls back to `choices[0].message.reasoning` when `content`
    is empty so Qwen3 thinking-mode responses surface useful text
    even when the answer didn't fit in the budget.
- `event_processor.insertNormalizedEvents` returns real DB row
  IDs via `.returning()` instead of `id: 0` placeholders.
  Required for ingest-time vector indexing; consumers who relied
  on the placeholder behavior… don't exist (verified across the
  repo).
- Memory limit bumped 512Mi → 1Gi in the base deployment;
  homelab overlay further bumps to 2Gi to absorb Ask streams +
  enricher LLM fetch buffering on bigger workloads.
- TLS secret name in the base IngressRoute scrubbed from a
  cluster-specific wildcard name to the placeholder
  `agentpulse-tls`. Real cert names go in the gitignored
  overlay.

### Fixed

- **Search returned 500 in 2ms** under any concurrent ingest
  load. The FTS backend was opening a second `bun:sqlite`
  connection that raced the primary connection's WAL snapshot.
  Now shares the drizzle-owned handle with `PRAGMA
  busy_timeout = 5000` so brief writer collisions block + retry
  instead of throwing.
- **Ask SSE stream dropped during enricher warmup.** With LLM
  expansion in front of the main Ask call, time-to-first-token
  on local-Qwen setups climbed to 15–20s. The route now emits
  `: keepalive\n\n` every 5s while the model is warming, so the
  browser / Traefik don't time out the idle connection.
- **Vector backfill stuck at 22 events** with `running: true`.
  Events without extractable text (`Stop`, `SubagentStop`,
  `SessionEnd` with no content) were correctly skipped, but the
  next batch query's LEFT JOIN re-surfaced them indefinitely.
  Now writes a `dim=0` placeholder row so the join excludes them
  from future batches; the cosine query already filters by
  `dim = adapter.dim` so placeholders are invisible to lookups.
- **Pre-existing FTS data wasn't indexed** on upgrades — triggers
  only fire on new writes. The boot-time backfill (above) closes
  this gap automatically.
- **Ollama embed URL hit `/v1/api/embed` (404)** when the LLM
  provider's `baseUrl` ended in `/v1` (the standard OpenAI-
  compatible chat path). Embed adapter now strips a trailing
  `/v1` before building the embed URL.
- **Pod OOMed mid-Ask-stream** under 512Mi limit (exit 137).
  Memory bumped + responsible code paths tightened.
- **AND-mode FTS query of full Ask message** practically never
  matched — every token had to appear in one document. The Ask
  resolver now passes only the stopword-filtered tokens and uses
  OR mode; users still get AND in the search box where
  specificity is the goal.

### Fixed — documentation

- Postgres backend is not yet implemented. README, wiki, and
  release notes previously implied `DATABASE_URL=postgres://…`
  works; it doesn't (parses, then falls back to SQLite with a
  warning). Tracking issue #12. Phased port plan in
  `thoughts/2026-04-24-postgres-backend-plan.md`.

## [0.2.0-pre.1] — 2026-04-23

First pre-release after 0.1.0. Focused on making setup friction-free
and adding a conversational interface on top of the session state.
Breaking changes: none — existing 0.1.0 deployments migrate forward
automatically (new columns added via idempotent ALTER TABLE with a
retry-on-lock path).

### Added

#### Ask assistant (Labs)

- **Global chat at `/ask`** — ask questions about your live sessions
  ("how is the agentpulse one progressing?", "any stuck agents?",
  "give me a status across all active tabs"). Uses the LLM provider
  marked default in Settings → AI.
- **Resolver + context builder** — scores active sessions by fuzzy
  match on displayName / cwd / branch / currentTask / agentType and
  builds a terse `<sessions>` block (metadata + plan + tail of
  meaningful events) for the LLM. Breadth hints (all/every/across/…)
  widen the pool to 20 sessions.
- **Persistent threads** in `ask_threads` / `ask_messages` with
  provenance chips linking replies back to the sessions that
  informed them.
- **SSE streaming** on the web: tokens render live as they arrive.
  Gated to HTTP/1.1-safe response headers (no `Transfer-Encoding`)
  so Traefik + HTTP/2 don't reject the stream.
- **Markdown rendering** for assistant replies via the existing
  `MarkdownContent` component (remark-gfm tables / strikethrough,
  fenced code blocks, links). User messages stay plain pre-wrap.

#### Ask via Telegram

- DM the enrolled bot with any free-form question and get a grounded
  reply back in the same chat. One persistent thread per Telegram
  chat; context carries between messages.
- **Origin-preserving delivery**: a Telegram-origin question answers
  only in Telegram; a web question answers only in the HTTP response.
  Thread rows carry `origin` + `telegramChatId`; the service rejects
  cross-origin replies. AskPage shows Telegram threads with a blue
  badge and disables the composer on them.
- **Per-channel opt-out** (`askEnabled` in channel config) surfaced
  as a checkbox in Settings → Telegram. Default on.
- 4096-char chunking with newline-preferred split boundaries;
  `typing…` indicator while the LLM generates.

#### Telegram setup (first-class in-app)

- **Paste-token wizard** replaces the old env-var-only flow. Bot
  token + webhook secret live encrypted (AES-256-GCM via the
  existing secrets module) in the `settings` table. Env vars still
  work as a bootstrap fallback.
- `POST /channels/telegram/credentials` validates the token via
  `getMe`, auto-generates a webhook secret, optionally auto-
  registers the webhook using `window.location.origin`. Rotation
  and removal are single-button actions.
- **Polling delivery mode** for instances that aren't publicly
  reachable (home-lab, NAT'd, private-DNS MetalLB). Long-polling
  `getUpdates` on a 25-second timeout; auto-resumes on boot. UI
  lets users switch between webhook and polling at any time — the
  service tears down whichever side isn't wanted before standing
  up the new one.

#### AI provider UX

- **"Load available models"** button on the provider form. Probes
  `/models` (OpenAI-compatible) or `/v1/models` (Anthropic) with the
  in-form connection details and turns the Model field into a
  dropdown of the server's actual loaded models. Invalidates on
  connection-detail change so a stale list can't get saved.

#### Setup & onboarding

- **Dashboard empty state** now shows a `FirstRunWelcome` card that
  collapses the three first-run tasks (mint API key, copy install
  command, start an agent) into one screen. Minting works inline —
  no more hunting through Settings.
- Setup page Step 1 lists existing active key prefixes, adds a
  "Create new key" button that threads the raw value through to the
  config blobs, keeps the paste-an-existing-key path.

#### Resilience

- **Auto-reload on expired Authentik session**: api fetches now use
  `redirect: "manual"`; cross-origin 302s surface as `opaqueredirect`
  and trigger a top-level `window.location.reload()`, which DOES
  follow the redirect and completes the OIDC round-trip silently.
  WebSocket counterpart: three consecutive close events with no
  successful open between them triggers the same reload. Successful
  opens reset the counter.
- **DB migrations retry on SQLite lock contention** with exponential
  backoff (250ms → 32s). Previously the migration loop swallowed
  "database is locked" errors as if they were idempotent "column
  exists" failures, leaving new pods running against a stale schema.

### Changed

- New Telegram setups default to **polling mode**. Webhook requires
  a public URL, which most home-lab deployments don't have.
- Watcher **no longer listens to `session_updated` events**. Every
  hook ingest, supervisor heartbeat, and the 60-second stale-session
  sweeper fire that event; the watcher was enqueuing a trigger-less
  `manual` run on each one (~19 runs/minute for an active session
  against 6 real triggers). Dedupe short-circuited them before the
  LLM call but the churn still generated hundreds of DB rows and
  amplified cold-start LLM failures. `session_event` alone covers
  the real triggers (UserPromptSubmit / Stop / TaskCompleted /
  ai_error / plan_update).

### Fixed

- **Telegram webhook 401** when the channel was enrolled and the
  callback reached the server. Hono's path-prefixed `use()`
  middleware applied the auth guard to the public webhook route
  even though the handler was registered first; merging the public
  webhook into the `api` bundle made it inherit auth from unrelated
  sibling routers (`sessions`, `settings`, `ai`, `labs`, etc. all
  do `use("*", requireAuth())`). Fixed by mounting
  `telegramWebhookRouter` directly on the root app outside the
  `api` bundle and switching `channelsRouter` to per-route auth.
- **Ask streaming `ERR_HTTP2_PROTOCOL_ERROR`**: Hono's `streamSSE`
  helper unconditionally sets `Transfer-Encoding: chunked`, which
  is a connection-specific header **forbidden** by HTTP/2 (HTTP/2
  has its own framing). Traefik terminates HTTP/2 with the browser,
  sees the illegal header, browser rejects. Switched to a manual
  `ReadableStream` + `new Response(stream, { headers })` — Bun +
  Traefik now negotiate framing per-connection (HTTP/2 DATA frames
  downstream, chunked upstream). An initial `: stream-open` comment
  nudges strict proxies to flush response headers immediately.
- **Surface upstream errors in the UI**: the default `request()`
  helper swallowed server-side `{ error: string }` bodies on !ok,
  leaving users staring at a generic "API error: 502 Bad Gateway".
  Now reads the JSON body and shows the server's error field (falls
  back to text / status). Added server-side logging on Telegram
  `setWebhook` failures so operators can see Telegram's refusal
  reason ("Bad Request: bad webhook: IP address X is reserved")
  in pod logs.
- Telegram enrollment path on startup no longer hangs when the DB
  is locked during a rolling pod update (retry path above).

## [0.1.0] — 2026-04-23

First tagged state of the public repo. Everything below ships in the image
currently deployed at `agentpulse.xmojo.net`.

### Added

#### Authentication

- **Local accounts** (username + password) as a third auth source alongside
  Authentik forwardauth and API-key bearer. Priority order:
  Authentik header → `ap_session` cookie → API key.
- First-run signup flow: when the users table is empty and
  `AGENTPULSE_ALLOW_SIGNUP` is true (default), the login page auto-switches
  to signup and the first account is created as an admin and auto-logged-in.
- Optional bootstrap admin via `AGENTPULSE_LOCAL_ADMIN_USERNAME` /
  `AGENTPULSE_LOCAL_ADMIN_PASSWORD` — re-synced on every boot.
- `POST /auth/change-password` — local accounts can rotate their own
  password; all other sessions for that user are revoked.
- `GET /auth/me` — public introspection endpoint the UI uses to decide
  between login page, signup page, and app shell.
- Session storage: SHA-256-hashed tokens in `auth_sessions`, 30-day
  lifetime, lazy expiry on read + hourly sweeper.

#### AI control plane (Labs)

All AI features ship gated behind per-feature Labs flags and a master
`AGENTPULSE_AI_ENABLED` runtime switch.

- **Watcher runtime** with durable wake queue (`ai_watcher_runs`), lease-
  based claiming for horizontal scale-out, and crash-safe replay.
- **LLM adapters** for Anthropic and any OpenAI-compatible provider,
  credentials encrypted with AES-256-GCM via `AGENTPULSE_SECRETS_KEY`.
- **Secret redactor** with a default deny-list (AWS keys, JWTs, bearer
  tokens, etc.) plus user-configurable regex rules. Invalid user rules
  are skipped with a warning rather than crashing the pipeline.
- **Decision parser** and outgoing-prompt dispatch filter so watcher
  output can't silently inject commands.
- **Context builder** with cacheable prefix and explicit untrusted-content
  marking to stay inside Anthropic prompt-cache boundaries.
- **HITL (human-in-the-loop)** first-class workflow separated from
  proposals (`ai_hitl_requests` table), with remote delivery via
  notification channels.
- **Session intelligence classifier** — `GET /api/v1/ai/sessions/:id/intelligence`
  returns health status + reason code; batch endpoint for dashboard views.
- **Operator inbox** at `/inbox` — discriminated-union read model of open
  HITL items, stuck/risky sessions, and failed proposals. Supports
  snooze on failed-proposal items.
- **Project digest** at `/digest` — groups recent sessions by cwd with
  daily cache invalidated on refresh.
- **Template distillation** — `POST /ai/templates/distill` produces a
  draft template with provenance for user review.
- **Launch recommendation** — `POST /launches/recommendation` returns an
  advisory suggestion; the existing validator remains authoritative.
- **Risk classes** — `GET/PUT /ai/risk-classes` configure what triggers
  `ask_on_risk` policy. Defaults cover destructive commands, credential
  references, and recent test failures.
- **AI diagnostics** — `GET /api/v1/ai/diagnostics` returns queue depth,
  flag state, and OTel configuration.
- **Structured `ai_metric` log events** on every wake enqueue and run
  completion. Opt-in OpenTelemetry forwarding via `AGENTPULSE_OTEL_ENDPOINT`.

#### Notification channels (Labs)

- Pluggable **NotificationChannelAdapter** interface with registry +
  dispatcher.
- **Telegram channel** with HMAC-verified webhook, enrollment via
  `/start <code>` deep link, QR code + copy-link UI, bot-identity + webhook
  health diagnostics, test message button, delivery stats, and inline
  documentation for env vars.
- First-class Telegram settings panel with full setup UX.

#### Labs gating

- Per-feature flags stored in a single `labs` settings row.
- Registry merges stored partial with defaults so new flags inherit
  sensible defaults (shipped features default on, experimental default off).
- `LabsBadge` surfaced on nav items and settings panels so users know
  what's experimental.

#### Observability & hardening

- Codex rollout observer — surfaces sessions even when hooks fail.
- Live LLM integration test runner (replaces the previous flaky hermetic
  pipeline test).
- Telemetry pipeline: Cloudflare Worker + D1 at
  `telemetry-agentpulse.xmojo.net` for anonymous usage data.

#### UI / UX

- **Top bar with Admin + User dropdowns** in the top-right, side nav
  focused on workflow (Dashboard, Sessions, Inbox, Digest, Templates).
- Session detail **AI tab** with HITL approval panel.
- **Settings page** AI watcher section.
- Session detail decomposition: `SessionHeader`, `ActivityTimeline`,
  `ControlHistory`, `InlineRename`, `SessionOverflowMenu`.
- Templates page decomposition: `TemplateList`, `TemplateEditor`,
  `TemplatePreview`, plus `HostCompatibilityPanel` and
  `RecentLaunchesPanel`.
- Markdown export for session transcripts.

### Changed

- **Session lifecycle** — `working` blocks `idle` / `completed` transitions.
  `completed` sessions reanimate when new activity arrives (sets
  `endedAt: null`). Stuck-working recovery after 60 minutes without events.
- **Architecture remediation** — removed `correlation-enricher` (5-line
  false abstraction), introduced pure `correlation-resolver` +
  `launch-dispatch.associateObservedSession`. Transcript round-robin
  worker (3 sessions/tick, 2s interval).
- Side nav no longer contains Setup / Hosts / Settings — those moved to
  the top-bar Admin + User dropdowns.

### Fixed

- Mobile hamburger menu z-stacking under sticky page chrome — the overlay
  now renders via `createPortal` to `document.body` to escape the Layout
  stacking context. Works around an iOS Safari sticky-inside-scroll bug.
- TopBar dropdowns painting under the SessionTabs strip — lifted TopBar
  to `relative z-30`.
- Mobile SessionDetail chrome compacted so messages have room.
- Relay template escaping in `scripts/setup.ts` (unescaped backticks in
  a template literal terminated the outer template early).

### Deployment

- Docker image: `ghcr.io/jstuart0/agentpulse:latest` (linux/amd64).
- Kubernetes manifests under `deploy/k8s/` target the `thor` cluster
  with Authentik SSO + Traefik IngressRoute.
- Local install: `docker run -d -p 127.0.0.1:3000:3000 -v agentpulse-data:/app/data -e DISABLE_AUTH=true`.
- Remote hook relay: `curl -sSL https://server/setup-relay.sh | bash -s -- --key ap_xxx`.

[Unreleased]: https://github.com/jstuart0/agentpulse/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/jstuart0/agentpulse/compare/v0.9.0...v0.10.0
[0.2.0-pre.3]: https://github.com/jstuart0/agentpulse/releases/tag/v0.2.0-pre.3
[0.2.0-pre.2]: https://github.com/jstuart0/agentpulse/releases/tag/v0.2.0-pre.2
[0.2.0-pre.1]: https://github.com/jstuart0/agentpulse/releases/tag/v0.2.0-pre.1
[0.1.0]: https://github.com/jstuart0/agentpulse/releases/tag/v0.1.0
