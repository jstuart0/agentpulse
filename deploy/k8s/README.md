# AgentPulse — Kubernetes manifests

## Manifest index

| File | Purpose |
|------|---------|
| `00-namespace.yaml` | `agentpulse` namespace |
| `01-secret-template.yaml` | Secret shape reference (no real values) |
| `02-configmap.yaml` | Non-sensitive config (PORT, PUBLIC_URL placeholder) |
| `03-pvc.yaml` | Persistent volume claim for SQLite data |
| `04-deployment.yaml` | Main deployment (non-root, read-only FS, probes) |
| `05-service.yaml` | ClusterIP service |
| `06-middleware.yaml` | Traefik middlewares (strip, forwardAuth, inject-verify, HTTPS redirect, rate limit) |
| `07-ingressroute.yaml` | Traefik IngressRoute (HTTPS + HTTP→HTTPS redirect) |
| `08-limitrange.yaml` | Namespace LimitRange (default container resource envelope) |
| `09-resourcequota.yaml` | Namespace ResourceQuota (cluster guardrails) |
| `10-networkpolicy.yaml` | NetworkPolicy (ingress restricted to Traefik namespace) |
| `11-serviceaccount.yaml` | ServiceAccount with no auto-mounted token |
| `12-backup-pvc.yaml` | Backup output PVC (NFS-backed, RWX, 100Gi) |

`PUBLIC_URL` (in `02-configmap.yaml`) is load-bearing: `/setup-relay.sh` takes the server address it installs from it, and answers 503 without it. Relay keys need the Hook ingest + Observe scopes.

## Storage stance and backup architecture (C3)

**SQLite stays on local block storage.** WAL mode (enabled via `PRAGMA journal_mode = WAL`) requires
shared-memory semantics that break on network filesystems (NFS, network-mounted Ceph, etc.). Relocating
the live `agentpulse.db` to an NFS-backed PVC causes silent corruption. See:
https://www.sqlite.org/wal.html#noshm

**Do NOT change `agentpulse-data` to an NFS-backed storage class.** The live DB must remain on a
local block storage class (e.g. `local-path`).

**Durability via backup sidecar.** The `agentpulse` pod includes a `backup-sidecar` container that:
- Wakes at 04:15 UTC daily and calls `sqlite3 /data/agentpulse.db "VACUUM INTO '/backups/agentpulse-<TS>.db.tmp'"`, then verifies with `PRAGMA integrity_check` before an atomic rename to the final name (AGEN-54).
- `VACUUM INTO` is a read-only, concurrent-safe snapshot — the app keeps writing during the backup — and completes in one bounded pass, unlike the earlier `.backup`-based approach which could livelock under sustained write load.
- Output lands on the `agentpulse-backups` PVC, which IS NFS-backed (only backup files, never the live DB).
- Applies retention (30 daily + 12 monthly survivors) after each successful backup.
- Failures surface in `kubectl logs deploy/agentpulse -c backup-sidecar`.

**Postgres is available now.** As of v0.4.0, AgentPulse supports a full PostgreSQL backend.
See the Postgres overlay section below and `deploy/overlays/postgres/README.md` for the
deployment runbook. The backup sidecar is a Medium-severity mitigation for single-instance
SQLite deployments; it is removed automatically by the Postgres overlay.

**Restore runbook**: see `deploy/k8s/BACKUP-RESTORE.md`.

---

## Data volume sizing

AGEN-16 changed event storage to keep every distinct tool call instead of
silently dropping most of them under the old content-window dedup — growth
is real and higher than a pre-AGEN-16 install would suggest. After the
growth mitigations in this release (raw `tool_response` capped at 4,096
chars in `rawPayload`, `tool_input` no longer duplicated into `rawPayload`),
a 30-day replay of a real workload measured:

- ~840 MB / 30 days on SQLite
- 28 MB/day average, up to ~137 MB/day at peak
- a storage class that **enforces** the PVC's `storage` request fills in
  roughly **37 days** at that rate

`storageClassName: local-path` (the default in `03-pvc.yaml`) does **not**
enforce the request — it's bound by node disk instead, so it won't reject
writes at 1Gi. On a storage class that does enforce size, raise the request
before deploying, or configure retention (below). A PVC default-size policy
is still a follow-up (not yet implemented).

### Event retention (AGEN-24)

`eventsRetentionDays` (Settings → Session Configuration → Event Retention,
or `PUT /api/v1/settings {"key":"eventsRetentionDays","value":<days>}`) is
**disabled by default** — unset, `0`, or negative all mean "never delete."
Set it to a positive integer to enable a background pass (every
`AGENTPULSE_RETENTION_INTERVAL_MS`, default 1 hour, clamped to [60s, 24h] —
an out-of-range or non-integer value falls back to the 1-hour default with
a warning) that deletes `events` rows older than that many days, in
batches of 1,000 (percy TB10 review: 5,000-row batches held the event loop
148–202ms each on SQLite), without blocking ingest. The `sessions` row and
its denormalized state are never touched — the `events` history ages out, and
so do stored session summaries: the same pass deletes a summary generated
before the cutoff (a row left `generating` is spared while its lease is live, and a lapsed one is deleted only if it is also older than the cutoff), in
batches of 500, in its own transaction under the same advisory lock on
Postgres. Besides summaries, the pass deletes managed-delivery receipts (see
"Upgrading to migrations 0018 and 0019" below), and it does that **whether or not
`eventsRetentionDays` is set**: receipts older than 72 hours go in batches of 1,000 on
every tick, with no advisory lock, even when event retention is disabled.
`GET /api/v1/health`'s `retention` field reports the last pass as `lastRun`
(`rowsDeleted`, `summariesDeleted`, `receiptsDeleted`, `durationMs`, `disabled`) and, separately, `lastSkip` when
a pass was skipped (`already_running`, or on Postgres `lock_held_elsewhere`
— another replica already held the per-batch advisory lock), plus the next
scheduled tick.

**Postgres time zone (percy TB10 review, item 1 — critical):** `created_at`
is TEXT rendered in the connection's `TimeZone` GUC. Every postgres-js
connection this app opens now pins `connection: { TimeZone: "UTC" }`
(`src/server/db/client.ts`'s `PG_CONNECTION_OPTIONS`), so new rows always
render "+00" regardless of the server/database's default timezone. **This
does not retroactively fix existing rows**: if your Postgres server's
default timezone was not UTC before upgrading to this release, rows
written before the upgrade keep their local-time-with-offset text and are
compared against the retention cutoff using that historical offset (they
age out correctly once they're unambiguously past the cutoff by more than
the offset; only rows within one offset-width of the cutoff at upgrade
time are affected, and only until they naturally age out).

**Reclaiming space after enabling retention (SQLite):** deleting rows frees
pages inside the SQLite file but does not shrink it on disk unless the
database was created with `PRAGMA auto_vacuum = INCREMENTAL` — the
retention pass runs `PRAGMA incremental_vacuum` automatically in that case.
Every install prior to this release (and any fresh install using the
default PRAGMAs) has `auto_vacuum = NONE`, so the file will not shrink on
its own; reclaim the space with a one-time, **blocking** `VACUUM` during a
maintenance window (stop write traffic first — `VACUUM` rewrites the whole
file and briefly holds an exclusive lock):

```bash
kubectl -n <namespace> exec -it deploy/agentpulse -- sqlite3 /app/data/agentpulse.db 'VACUUM;'
```

This is never run automatically by the server. On the Postgres overlay,
`autovacuum` already reclaims space from deleted rows — no manual step
needed.

---

## Upgrading to migration 0003 (AGEN-16: event dedup)

Migration `0003` adds a `dedup_key` column and two indexes
(`idx_events_session_id_id`, `uq_events_session_dedup_key`) to the `events`
table. It runs automatically on boot, on both SQLite and Postgres, but the
two backends have different operational implications.

**SQLite**

- **Back up `agentpulse.db` before upgrading.** See `BACKUP-RESTORE.md` for
  the restore runbook; the backup sidecar already does this daily, but take
  a fresh manual backup immediately before the upgrade regardless.
- The migration itself (the column add plus both indexes) is synchronous at
  boot and fast at realistic database sizes. This release also does a
  one-time rebuild of the SQLite full-text-search index (search deletes
  move from a full-table scan to a row-id lookup); that rebuild runs inside
  the same boot transaction, is idempotent, and is proportional to the
  number of indexed (searchable) events — seconds, not minutes, at typical
  database sizes. `/health` returns `503` (`dbReady: false`) until boot
  finishes, so the `startupProbe` won't route traffic mid-migration.

**Postgres**

- Building `uq_events_session_dedup_key` (a unique index) takes a `SHARE`
  lock on `events` for the duration of the build. On a small-to-moderate
  `events` table this is milliseconds to low hundreds of milliseconds and
  safe to let run inline at boot. On a large table, do the index builds
  out-of-band, in a maintenance window, before rolling out this version:

  ```sql
  -- Run against the Postgres database directly, before deploying the new image.
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_session_id_id
    ON events (session_id, id);
  CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_events_session_dedup_key
    ON events (session_id, dedup_key);
  ```

  `CONCURRENTLY` avoids the `SHARE` lock (it takes longer, and doesn't run
  inside a transaction, but doesn't block writes to `events` while it
  builds). A `CONCURRENTLY` build can fail partway through and leave an
  **invalid** index behind — Postgres will not use an invalid index, and a
  plain `CREATE INDEX IF NOT EXISTS` afterwards silently skips it instead of
  fixing it. Verify both indexes are valid before considering the upgrade
  complete:

  ```sql
  SELECT indexrelid::regclass AS index_name, indisvalid
    FROM pg_index
    WHERE indexrelid IN (
      'idx_events_session_id_id'::regclass,
      'uq_events_session_dedup_key'::regclass
    );
  ```

  If either row shows `indisvalid = false`, drop and rebuild that index
  before deploying:

  ```sql
  DROP INDEX CONCURRENTLY IF EXISTS <index_name>;
  -- then re-run the matching CREATE INDEX CONCURRENTLY statement above
  ```

  Once both indexes are `indisvalid = true` out-of-band, the app's own
  migration runner sees them already present (`IF NOT EXISTS`) and does no
  further work for them at boot.

See `deploy/overlays/postgres/README.md` for the general Postgres overlay
setup this applies on top of.

---

## Upgrading to migration 0004 (agent-type filter index)

Migration `0004` adds one index, `idx_sessions_agent_type_last_activity`,
on `sessions (agent_type, last_activity_at)`. It runs automatically on
boot, on both SQLite and Postgres, and is idempotent (`IF NOT EXISTS`) on
both — a pre-created index under the same name doesn't break boot.

**Postgres**

- Building this index takes a `SHARE` lock on `sessions` for the duration
  of the build, the same tradeoff `0003`'s indexes make on `events`. On a
  small-to-moderate `sessions` table this is milliseconds and safe to run
  inline at boot. On a large table, pre-create it out-of-band, in a
  maintenance window, before rolling out this version:

  ```sql
  -- Run against the Postgres database directly, before deploying the new image.
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_agent_type_last_activity
    ON sessions (agent_type, last_activity_at);
  ```

  `CONCURRENTLY` avoids the `SHARE` lock (it takes longer, and doesn't run
  inside a transaction, but doesn't block writes to `sessions` while it
  builds). A `CONCURRENTLY` build can fail partway through and leave an
  **invalid** index behind — Postgres will not use an invalid index, and a
  plain `CREATE INDEX IF NOT EXISTS` afterwards silently skips it instead of
  fixing it. Verify it's valid before considering the upgrade complete:

  ```sql
  SELECT indexrelid::regclass AS index_name, indisvalid
    FROM pg_index
    WHERE indexrelid = 'idx_sessions_agent_type_last_activity'::regclass;
  ```

  If that row shows `indisvalid = false`, drop and rebuild it before
  deploying:

  ```sql
  DROP INDEX CONCURRENTLY IF EXISTS idx_sessions_agent_type_last_activity;
  -- then re-run the CREATE INDEX CONCURRENTLY statement above
  ```

  Once the index is `indisvalid = true` out-of-band, the app's own
  migration runner sees it already present (`IF NOT EXISTS`) and does no
  further work for it at boot.

---

## Upgrading to migration 0005 (AGEN-24 percy review: event retention index)

Migration `0005` adds one index, `idx_events_created_at_id`, on
`events (created_at, id)` — it backs the event-retention pass's batch
`SELECT ... WHERE created_at < ? ORDER BY created_at, id LIMIT ...` (percy
measured 48ms → 0.04ms per idle tick on Postgres; SQLite already had an
equally-capable single-column index — see below). It runs automatically
on boot, on both SQLite and Postgres, and is idempotent (`IF NOT EXISTS`)
on both.

**SQLite**: no action needed. SQLite appends the rowid (which is `events.id`
for this table) to every non-unique index's key internally, so the
pre-existing `idx_events_created_at` (added before AGEN-24) already behaves
like a `(created_at, id)` composite for this query — `EXPLAIN QUERY PLAN`
shows either index used depending on install history, and both are
equally non-scanning.

**Postgres**

- Building this index takes a `SHARE` lock on `events` for the duration of
  the build, the same tradeoff `0003`'s indexes make. On a small-to-moderate
  `events` table this is milliseconds and safe to run inline at boot. On a
  large table (which is exactly the AGEN-16 growth scenario this feature
  exists to bound), pre-create it out-of-band, in a maintenance window,
  before rolling out this version:

  ```sql
  -- Run against the Postgres database directly, before deploying the new image.
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_created_at_id
    ON events (created_at, id);
  ```

  `CONCURRENTLY` avoids the `SHARE` lock (it takes longer, and doesn't run
  inside a transaction, but doesn't block writes to `events` while it
  builds). A `CONCURRENTLY` build can fail partway through and leave an
  **invalid** index behind — Postgres will not use an invalid index, and a
  plain `CREATE INDEX IF NOT EXISTS` afterwards silently skips it instead of
  fixing it. Verify it's valid before considering the upgrade complete:

  ```sql
  SELECT indexrelid::regclass AS index_name, indisvalid
    FROM pg_index
    WHERE indexrelid = 'idx_events_created_at_id'::regclass;
  ```

  If that row shows `indisvalid = false`, drop and rebuild it before
  deploying:

  ```sql
  DROP INDEX CONCURRENTLY IF EXISTS idx_events_created_at_id;
  -- then re-run the CREATE INDEX CONCURRENTLY statement above
  ```

  Once the index is `indisvalid = true` out-of-band, the app's own
  migration runner sees it already present (`IF NOT EXISTS`) and does no
  further work for it at boot.

---

## Upgrading to migration 0006 (AGEN-27: pg_trgm search index)

Migration `0006` adds `pg_trgm` GIN indexes so Postgres `ILIKE '%term%'`
event/session search stops doing a sequential scan of the whole `events`
table on every query — 4 indexes on `sessions`, 6 partial indexes on
`events` (restricted to the same event types SQLite's FTS5 indexes). SQLite
is unaffected — this migration is Postgres-only.

**Extension availability**

`pg_trgm` requires `CREATE EXTENSION`, which some managed Postgres
providers restrict to superuser. The migration feature-detects this: if
`CREATE EXTENSION pg_trgm` fails for any reason, it logs a `WARNING` and
skips all 10 indexes — search keeps working via the pre-existing
sequential-scan ILIKE path, just without the speedup. Nothing else in the
app changes behavior; there is no manual recovery step required if this
happens, only degraded search latency at scale. If your provider supports
installing `pg_trgm` after the fact (e.g. by granting the role
`rds_superuser` on RDS, or running `CREATE EXTENSION pg_trgm;` yourself as
an admin), do so and re-run the migration (or re-run the two `DO` blocks
in the `drizzle/postgres/0006_*.sql` migration file directly) to
pick up the indexes on the next boot.

**Automatic build is skipped above 100,000 rows (percy AGEN-27 review,
High 3)** — building 10 GIN indexes takes a `SHARE` lock on
`sessions`/`events` for the duration of each build; measured ~22s at
1,000,000 events, blocking ingest for that whole window. To avoid that on
an existing install with meaningful data, the migration runs `ANALYZE
events` and then checks `pg_class.reltuples`: above 100,000 (estimated
rows — an autovacuum-maintained statistic, not exact, which is fine for a
threshold this coarse) it **skips the automatic build entirely** and logs
a `WARNING` pointing at the `CREATE INDEX CONCURRENTLY` recipe below. A
never-analyzed table reports `reltuples = -1` ("unknown"), not `0` —
running `ANALYZE` first before the check is load-bearing (percy AGEN-27
review, TB22): without it, a large-but-never-analyzed `events` table would
read as "unknown" and the migration treats that the same as "too large to
risk" — it **skips and warns** rather than assuming small and building
inline. A genuinely fresh, empty install reports `reltuples = 0` after
that same `ANALYZE` and always gets the automatic build — the skip only
applies to installs that already have (or might have) real data. A
skipped or partially-completed build (see the next paragraph) is visible
without reading logs: `GET /api/v1/health`'s `searchIndexes` field reports
`{ present: boolean, missing: string[] }`, checked once at boot
(`src/server/services/search/search-index-status.ts`) by querying
`pg_index`/`pg_class` directly and requiring `indisvalid` — an index left
behind in an unusable state by a failed `CONCURRENTLY` build does not
count as present.

**After a bulk import or restore, run `ANALYZE events;`** — Postgres's
planner relies on up-to-date statistics to pick a good query plan, and a
bulk-loaded table (a restored backup, a data migration) can otherwise sit
with stale or empty statistics until autovacuum catches up on its own
schedule. This matters beyond the reltuples gate above: `searchEvents`'
adaptive two-plan strategy (percy AGEN-27 review, TB26 — see CLAUDE.md's
search backend note) leans on the planner picking a reasonable default
plan for the common case, falling back to a forced trigram scan only when
that default plan is canceled by its own 150ms timeout. Stale statistics
don't break correctness (the fallback still catches a slow plan and
completes it correctly), but they can make Plan A fall back more often
than necessary. `VACUUM (ANALYZE) events;` is safe to run at any time,
including against a live database.

The session summary (AGEN-69, below) reads `events` through bounded probes
whose plans depend on the same statistics, so the same advice holds after a
restore or bulk load: run `VACUUM (ANALYZE) events;`. Stale statistics make
the summary's "too little activity" and "this session has moved on" probes
slower, not wrong.

**A build failure never blocks boot (percy AGEN-27 review, Critical 2)** —
the index-build step is wrapped in its own exception handler: a transient
failure partway through (disk full, lock timeout, OOM, whatever) logs a
`WARNING` with the underlying error — it never aborts the migration
transaction or crash-loops boot. Note the rollback granularity: PL/pgSQL's
`EXCEPTION` block rolls back to an implicit savepoint at block entry, so a
failure undoes every `CREATE INDEX` already run in *that same attempt*,
not just the one that failed (`IF NOT EXISTS` still makes the next boot's
retry attempt idempotent). Re-run the `CREATE INDEX` statements from the
migration file (or the `CONCURRENTLY` recipe below) once the underlying
issue is resolved.

**Index size** — per percy's measurements, expect each trigram GIN index
to run roughly 55-112% of the `events` table's own heap size (varies by
which column/expression it covers and how much of it is non-null across
the partial index's event-type population). Building all 6 events indexes
on a large table is therefore a meaningful, multi-index storage cost, not
just a locking one — budget disk headroom accordingly before running the
`CONCURRENTLY` recipe on a large existing install.

**Postgres**

- Building 10 GIN indexes takes a `SHARE` lock on `sessions`/`events` for
  the duration of each build, the same tradeoff `0003`'s and `0004`'s
  indexes make. On a small-to-moderate database (below the 100,000-row
  automatic-skip threshold above) this is milliseconds to low seconds per
  index and safe to let run inline at boot. On a large table (whether the
  migration skipped automatically, or a build attempt failed partway and
  logged a `WARNING`), do the index builds out-of-band, in a maintenance
  window, before rolling out this version:

  ```sql
  -- Run against the Postgres database directly, before deploying the new image.
  -- Requires pg_trgm; installing the extension itself does NOT need CONCURRENTLY.
  CREATE EXTENSION IF NOT EXISTS pg_trgm;

  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_display_name_trgm
    ON sessions USING gin (display_name gin_trgm_ops);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_cwd_trgm
    ON sessions USING gin (cwd gin_trgm_ops);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_current_task_trgm
    ON sessions USING gin (current_task gin_trgm_ops);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_notes_trgm
    ON sessions USING gin (notes gin_trgm_ops);

  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_content_trgm
    ON events USING gin (content gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_prompt_trgm
    ON events USING gin ((raw_payload->>'prompt') gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_message_trgm
    ON events USING gin ((raw_payload->>'message') gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_summary_trgm
    ON events USING gin ((raw_payload->>'summary') gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_why_trgm
    ON events USING gin ((raw_payload->>'why') gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_title_trgm
    ON events USING gin ((raw_payload->>'title') gin_trgm_ops)
    WHERE event_type IN ('UserPromptSubmit','AssistantMessage','Stop','TaskCreated','TaskCompleted','SubagentStop','SessionEnd','AiProposal','AiReport','AiHitlRequest');
  ```

  `CONCURRENTLY` avoids the `SHARE` lock (it takes longer, and doesn't run
  inside a transaction, but doesn't block writes to `sessions`/`events`
  while it builds). A `CONCURRENTLY` build can fail partway through and
  leave an **invalid** index behind — Postgres will not use an invalid
  index, and the app's own migration (a plain `CREATE INDEX IF NOT
  EXISTS`, no `CONCURRENTLY`) silently skips a same-named invalid index
  instead of fixing it. Verify all 10 are valid before considering the
  upgrade complete:

  ```sql
  SELECT indexrelid::regclass AS index_name, indisvalid
    FROM pg_index
    WHERE indexrelid IN (
      'idx_sessions_display_name_trgm'::regclass,
      'idx_sessions_cwd_trgm'::regclass,
      'idx_sessions_current_task_trgm'::regclass,
      'idx_sessions_notes_trgm'::regclass,
      'idx_events_content_trgm'::regclass,
      'idx_events_prompt_trgm'::regclass,
      'idx_events_message_trgm'::regclass,
      'idx_events_summary_trgm'::regclass,
      'idx_events_why_trgm'::regclass,
      'idx_events_title_trgm'::regclass
    );
  ```

  If any row shows `indisvalid = false`, drop and rebuild that index
  before deploying:

  ```sql
  DROP INDEX CONCURRENTLY IF EXISTS <index_name>;
  -- then re-run the matching CREATE INDEX CONCURRENTLY statement above
  ```

  Once all 10 indexes are `indisvalid = true` out-of-band, the app's own
  migration runner sees them already present (`IF NOT EXISTS`) and does no
  further work for them at boot.

---

## Upgrading to Postgres migrations 0007 and 0009 (user ownership, exclude flag)

Three Postgres migrations arrive with team mode and the exclude rule; `0008`
(acknowledgement timestamps) is described in the next section. SQLite has the
same schema under different numbers (`0006`, `0007`, `0008`), applied by the
same boot path; the lock discussion below is Postgres-only. All three run
in-band at boot, under the existing advisory lock, and need no manual step on
a small install.

**`0007_user_ownership.sql`** adds 15 columns, all with
`ADD COLUMN IF NOT EXISTS`: nullable `text` ownership columns on `sessions`
(`owner_user_id`, `ingest_key_id`), `api_keys` (`owner_user_id`,
`created_by_user_id`), `supervisors` (`owner_user_id`),
`supervisor_enrollment_tokens` (`created_by_user_id`), `control_actions` and
`launch_requests` (`requested_by_user_id`) and `ai_action_requests`
(`resolved_by_user_id`); and six on `users` (`auth_source` `NOT NULL DEFAULT
'local'`, `provider`, `subject`, `subject_source`, `display_name`,
`must_change_password` `NOT NULL DEFAULT false`). Adding a column with a
constant default doesn't rewrite the table on Postgres 11 or later. It also
creates three indexes, **none of them `CONCURRENTLY`**:

| Index | On | Note |
|---|---|---|
| `idx_sessions_owner_last_activity` | `sessions (owner_user_id, last_activity_at)` | Takes a `SHARE` lock on `sessions` while it builds: hook writes (which update `sessions`) wait until it finishes. |
| `idx_api_keys_owner` | `api_keys (owner_user_id)` | Small table. |
| `idx_users_provider_subject` (unique) | `users (provider, subject)` | Small table. |

On a large `sessions` table, pre-create the big one out-of-band, in a
maintenance window, before rolling out this version. The migration uses
`CREATE INDEX IF NOT EXISTS`, so it then skips the build:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_owner_last_activity
  ON sessions (owner_user_id, last_activity_at);
```

Then verify the index is valid; a failed concurrent build leaves an invalid
index behind that has to be dropped and recreated:

```sql
SELECT indisvalid FROM pg_index
 WHERE indexrelid = 'idx_sessions_owner_last_activity'::regclass;
```

**`0009_supervisor_exclude_rules_state.sql`** adds one nullable `text` column,
`supervisors.exclude_rules_state`, with `ADD COLUMN IF NOT EXISTS`. Instant at
any size. It holds only `invalid` (a host whose exclude file has an error) or
null; see the README's "Excluding directories" section.

Existing SQLite installs on the legacy `initializeDatabase()` path get the
same columns through its additive ALTER list.

Nothing about team mode changes at upgrade: the instance stays in solo mode
until an admin switches it, or you set `AGENTPULSE_MODE` (commented
placeholders are in `02-configmap.yaml`).

**Several limits are per replica.** Rolling updates on the Postgres overlay are
safe for migrations only. These live in each process's memory and reset on
restart, so with N replicas they are N times looser, and they briefly double
while a rolling deploy runs two generations: the hook rate limiter, the
per-owner session-creation limit (`AGENTPULSE_SESSION_CREATE_LIMIT`, default
120 a minute, team mode), the API-key mint limit (10 a minute), the
password-change failure limit (5 per 15 minutes per account), and the stats
scan queue and in-flight coalescing. The instance mode and every ownership
fact are read from the database on each request (no cache), so they are
consistent across replicas. Keep a single replica until the process-local
state is externalised; see "Detecting a split SQLite deployment" below for
what happens with more than one SQLite instance.

## Upgrading to migration 0007 (SQLite) / 0008 (Postgres): acknowledgement timestamps

These two migrations (`drizzle/sqlite/0007_session_ack_timestamps.sql`,
`drizzle/postgres/0008_session_ack_timestamps.sql` — the numbers differ
because Postgres carries an extra Postgres-only migration (`0006`,
AGEN-27's pg_trgm indexes) that SQLite never got, and user ownership
(sqlite `0006` / postgres `0007`) landed before this one) add two
nullable text columns to `sessions`:
`last_agent_turn_completed_at` (stamped on Stop) and
`last_user_acknowledged_at` (stamped on UserPromptSubmit and on the
synthetic `UserAcknowledge` hook). They back the dashboard's
WAITING-vs-IDLE distinction. Both are plain `ALTER TABLE ... ADD COLUMN`
with no default, no backfill and no index: instant on both dialects at any
table size, no lock window worth planning around, nothing to pre-create
out-of-band. Existing SQLite installs on the legacy `initializeDatabase()`
path get the same columns through its additive ALTER list. The Postgres
migration uses `ADD COLUMN IF NOT EXISTS` so an operator who already added
the columns by hand does not fail the in-band migration.

Rows that predate the columns stay `NULL`; the dashboard shows such a
session (active, not working) as IDLE until its next Stop or prompt
stamps one of the timestamps — nothing has finished yet, so nothing is
awaiting the user. No action is required; no backfill.

## Upgrading to SQLite migration 0010 (bounded Ask vector scan)

Applies to SQLite installs with vector search on (`AGENTPULSE_VECTOR_SEARCH=true`).
Postgres installs are unaffected: `event_embeddings` is SQLite-only, and there
is no Postgres counterpart to this migration (the dialects' numbers are level
again at `0010`; see `CLAUDE.md`'s "DB migrations" paragraph).

**What it does.** `drizzle/sqlite/0010_event_embeddings_scan_index.sql` adds
`idx_event_embeddings_model_dim_event` on `event_embeddings (model, dim,
event_id)`, which the Ask semantic scan names with `INDEXED BY`. An existing
install on the legacy init path gets the same index from `db/client.ts`
(whatever `AGENTPULSE_VECTOR_SEARCH` says, since AGEN-67); fresh installs and
`AGENTPULSE_LEGACY_INIT=false` get it from the Drizzle migration. Both use
`CREATE INDEX IF NOT EXISTS`, so an index you created by hand under that name
is left alone.

**First boot.** The index is built during boot, before the server serves, so
`/api/v1/health` stays 503 until it finishes (see the boot-window note under
"Known limitations" below for how long monitoring should tolerate that). On a warm table of about 164,000
rows (4,096-dimension vectors) the builder measured about 100 ms. A cold table
on a slow volume was not measured; if your probe window is tight and the table
is large, watch the first boot. The index is small (about 4 MiB at that size
in the builder's measurement) because it holds keys, not vectors.

**Memory.** The scan no longer needs memory proportional to the table: it
reads a few vectors at a time. The rows it reads still pass through the page
cache, which container memory accounting can include, so this section can't
tell you what limit is enough for your table. Size the limit from what you
observe after the first free-form Ask questions rather than from a formula,
and expect the first scan after a restart to read from a cold cache.

**Environment variables** (optional; set them on the Deployment). Out-of-range
numbers are clamped; a non-number falls back to the default.

| Variable | Default | Range | Effect |
|---|---|---|---|
| `AGENTPULSE_VECTOR_SCAN_MAX_ROWS` | `50000` | 1,000 to 5,000,000 | Most vectors one scan reads, newest first. |
| `AGENTPULSE_VECTOR_SCAN_MAX_MS` | `4000` | 250 to 60,000 | Longest one scan runs, pacing included. |
| `AGENTPULSE_VECTOR_SCAN_CPU_SHARE` | `0.3` | 0.05 to 1 | Share of CPU all concurrent scans together may use (`1` = no pacing). A lower share leaves more CPU for hook ingest while a scan runs, at the cost of a slower scan. |
| `AGENTPULSE_ASK_MAX_CONCURRENT` | `2` | 1 to 8 | Ask turns that run at once, web and Telegram together. Per process: with N replicas the real limit is N times this. |
| `AGENTPULSE_ASK_ANSWER_TIMEOUT_SECONDS` | `180` | 30 to 1800 | Ask: time limit of the model call that writes the answer, and of a per-session Q&A answer. The streamed answer gets the same limit. |
| `AGENTPULSE_AI_HELPER_TIMEOUT_SECONDS` | `20` | 5 to 300 | Time limit of the short helper calls: the Ask intent classifiers, Ask query expansion and the alert-rule yes/no check. They produce a few tokens, so this mostly covers a model that has to load first. |
| `AGENTPULSE_AI_FAST_PROVIDER_TIMEOUT_SECONDS` | `5` | 1 to 60 | Time limit of the attempt on the provider chosen for quick calls (Settings, AI). If it fails or times out the call is repeated on the default provider with the full helper limit, so the worst case is the two added. |
| `AGENTPULSE_SESSION_SUMMARY_TIMEOUT_SECONDS` | `360` | 30 to 1800 | Session summary: time limit of one model call, per call (the repair call gets it too). The summary lease is 2 × this + 60 s (780 s at the default) and the breaker window follows it. Use the same value on every replica. On Postgres a stuck `generating` row is recovered only when the lease lapses (13 minutes at the default, 61 at the maximum); SQLite also recovers it at boot. |

**Checking a scan after deploy.** Ask a free-form question (one that isn't a
launch, an approval or another direct command), then look in the server log
for these JSON lines:

- `ask_vector_scan_started`: `model`, `dim`. One per scan, before it reads.
- `ask_vector_scan`: `returned` (rows read), `scored`, `skipped` (orphans and
  wrong-size blobs), `statements`, `stopReason` (`exhausted`, `row_budget` or
  `time_budget`), `ms`, `busyMs` (CPU time the chunks used, user plus
  system, which is what the pacer sleeps off; `ms` also includes the sleeps that
  pace the scan and any time blocked on storage), `maxSliceMs` (the longest stretch without yielding to the
  event loop) and `oldestEventAt` (the oldest event the scan reached, or null).
  `stopReason: exhausted` means the scan covered every vector of the active
  model.
- `ask_vector_scan_error`: `reason` (`index_missing`, `table_missing` or
  `scan_failed`) and a truncated `message`. Logged once per boot per reason;
  the Ask turn goes on without semantic matches. `index_missing` means the
  migration above didn't run for this database.
- `vector_scan_coverage_partial`: once per boot, when a scan stopped on a
  budget; `stopReason`, `returned`, `oldestEventAt`.

Each turn also logs `ask_turn_started`, `ask_turn_path` and `ask_turn_done`
(counts, path and duration; never message text). Callers refused for load
get `503 busy` on the web; there is no log counter for them yet.

**Watching the embeddings backfill.** `GET /api/v1/ai/vector-search/status`
(`manage` scope for an API key) returns `progress`: `total`, `embedded`,
`pending`, `model`, `running`, `startedAt`, `finishedAt` and `error`. The log
has one `embedding_backfill_batch_started` (`cursor`, `rows`, `payloadBytes`)
and one `embedding_backfill_batch` (`cursor`, `embedded`, `skipped`, `ms`) per
batch. The backfill walks an id cursor in windows of 5,000 ids, never reads a
whole payload into JavaScript, and takes at most 32 rows or about 4 MiB of
payload per batch, so it can run beside ingest on a large table. It uses
SQLite's `octet_length()` (SQLite 3.43 or later); the code doesn't check the
version, so on an older SQLite the status shows an `error` and the log shows
`[embeddings] backfill failed`.

**Turning semantic search off.** Without a redeploy: Settings → AI → Vector
search → Enabled off, or `PUT /api/v1/ai/vector-search/status` with
`{"enabled":false}` (it takes effect without a restart). Ask then makes no semantic matches
and relies on keyword search. Stored embeddings stay. Removing
`AGENTPULSE_VECTOR_SEARCH` turns the feature off at the next boot.

**Known limits.** A Telegram update the poller hasn't confirmed is fetched
again after a restart; a slow or hung model, embedding or Telegram call delays
later Telegram messages in polling mode (Telegram API calls have no timeout);
the Ask limit is per process with no per-user fairness; and the scan and
limiter counters are only in the log lines above, not on `/health`. See the
Known limitations list in the 0.7.2 entry of `CHANGELOG.md` for the rest.

## Upgrading to migration 0011 (SQLite and Postgres): session summaries

`drizzle/sqlite/0011_ai_session_summaries.sql` and
`drizzle/postgres/0011_ai_session_summaries.sql` create one new
table, `ai_session_summaries`: one row per session, keyed by `session_id`,
cascading when the session is deleted. Both use `CREATE TABLE IF NOT EXISTS`
and touch no existing table, so there is no lock window and nothing to
pre-create out-of-band. Existing SQLite installs on the legacy
`initializeDatabase()` path get the same table through its additive step.
The table stays empty until someone turns on the Labs flag `sessionSummary`
and asks for a summary.

What a summary stores: the verified summary text (at most about 64 KB) and
its provenance (provider kind and model, token counts, cost, which events it
covers). Derived from prompts, agent replies and commands, so it is as
sensitive as the session. It is deleted with the session, and by the
retention pass when `eventsRetentionDays` is on (see Event retention above).

Limits that live in each server process, and so loosen with more than one
replica (keep the single-replica recommendation):

- Two summary generations run at once per process. A hung call frees its slot
  at the lease (780 s at the default call limit), so two hung runs can hold
  both for that long.
- A caller may make 6 summary requests a minute; in team mode, one running
  generation per caller.
- The per-caller breaker: three provider failures charged the per-call
  maximum within the breaker window (10 minutes, or two leases and a minute
  when longer: 27 minutes at the default call limit) make that caller's new requests answer busy for
  5, then 10, 20, 40 and 60 minutes on each consecutive re-open, until one of
  their calls succeeds. A session charged the maximum stays shut for 10
  minutes.
- The daily failure ceiling: once those maximum charges reach 25% of the
  daily AI cap in a local day, every summary request answers with the budget
  refusal until local midnight. With N replicas that is N quarters.

The daily AI cap itself is in the database (`ai_daily_spend`) and is shared
by every replica, the watcher and Ask. A restart clears the limits above.

## Homelab overlay

```
deploy/k8s-homelab/
├── kustomization.yaml         — patches base with real registry / hostname
├── deployment-patch.yaml      — private registry image + resource overrides
├── configmap-patch.yaml       — real PUBLIC_URL (replaces example.com)
├── ingressroute-https-patch.yaml — real hostname + wildcard TLS secret
└── ingressroute-http-patch.yaml  — real hostname
```

Apply base (OSS/example values):
```bash
kubectl apply -k deploy/k8s/
```

Apply homelab overlay (real values):
```bash
kubectl apply -k deploy/k8s-homelab/
```

---

## Updating AgentPulse (AGEN-155)

**Notify only.** The server checks once a day for a newer release and tells an admin (a badge in the
dashboard, and **Settings > Updates**, which says "Set both images (agentpulse and agentpulse-backup) to tag
X.Y.Z." for a pod). Nothing in a pod updates itself; the local updater refuses to run in a container. You
move the tags.

**Move both containers together.** The pod runs `agentpulse` and the `agentpulse-backup` sidecar from images
published under the same tags. Set both to the same `X.Y.Z`. The base uses `imagePullPolicy: IfNotPresent`,
so use an exact `X.Y.Z` tag (a floating `X.Y` would not be pulled again by a node that already has it).
In an overlay:

```yaml
images:
  - name: ghcr.io/jstuart0/agentpulse
    newTag: 0.12.3
  - name: ghcr.io/jstuart0/agentpulse-backup
    newTag: 0.12.3
```

Then apply and watch the rollout (confirm `kubectl config current-context` first, and pass the namespace):

```bash
kubectl apply -k deploy/<your-overlay>/
kubectl -n agentpulse rollout status deployment/agentpulse
```

**Back up first, and know that rollback means restore.** Trigger the manual backup in
`BACKUP-RESTORE.md` before you change the tags. After a release that adds a database migration an older image
can refuse to start on the migrated database, so going back is the restore procedure with that backup and
the older tags, not just an older tag. The upgrade notes below (`Upgrading to migration ...`) say what each
migration does. Verify an image before you run it with
`gh attestation verify oci://ghcr.io/jstuart0/agentpulse:0.12.3 --repo jstuart0/agentpulse` (the signed
release list doesn't cover container images). Images are `linux/amd64` only.

**Getting told in the cluster.** [Diun](https://crazymax.dev/diun/) runs in the cluster, watches the registry
and sends you a message; it changes nothing. Run it with `DIUN_PROVIDERS_KUBERNETES=true`, a ServiceAccount
with `get`, `list` and `watch` on pods, and these annotations on the pod template of the `agentpulse`
Deployment:

```yaml
spec:
  template:
    metadata:
      annotations:
        diun.enable: "true"
        diun.watch_mode: "all"
        diun.include_tags: '^\d+\.\d+\.\d+$'
```

**If the pod can't reach the internet.** The check does one HTTPS `GET` of a signed file on GitHub Pages. The
shipped NetworkPolicy leaves egress open, but if you restrict it (or the cluster has no outbound route), the
check ends as `unreachable` and says nothing: no banner, `/api/v1/health` stays `ok`, and at most one log
line a day. An admin sees the quiet "Can't verify updates. Update by hand." note until a check succeeds. To
stop the check outright, set `AGENTPULSE_UPDATE_CHECK=off` (uncomment it in `02-configmap.yaml`).

## Build-and-push workflow (S-23)

Release images (`X.Y.Z`, `X.Y`, `X`, `latest`) are built and pushed by `.github/workflows/release.yml`
(see `docs/RELEASING.md`). `scripts/build-and-push.sh` is for your own builds only: it tags by commit SHA and
never produces a release tag.

agentpulse uses `imagePullPolicy: IfNotPresent` with SHA-pinned tags. The
`scripts/build-and-push.sh` script handles the build:

```bash
# Default: ghcr.io/jstuart0
./scripts/build-and-push.sh

# Private homelab registry (replace with your registry host and port)
REGISTRY=<your-registry-host>:<port> ./scripts/build-and-push.sh
```

After pushing, update the `image:` field in `deploy/k8s/04-deployment.yaml`
(or `deploy/k8s-homelab/deployment-patch.yaml` for the homelab overlay) to
the printed SHA tag, then apply:

```bash
kubectl apply -k deploy/k8s-homelab/
kubectl -n agentpulse rollout status deployment/agentpulse
```

**Private / insecure registries**: if your registry requires authentication,
create an `imagePullSecret` in the `agentpulse` namespace and reference it in
the deployment. For insecure (HTTP) registries, add the registry address to
the Docker daemon's `insecure-registries` list.

---

## PV reclaim policy runbook (B-4)

> **Why**: `persistentVolumeReclaimPolicy` is a **PersistentVolume** field.
> Setting it on a PVC manifest for a dynamically-provisioned volume is silently
> ignored. The only way to change the reclaim policy is to patch the PV directly.

After first deployment, patch the backing PV to `Retain` so that deleting the
PVC (e.g. during a namespace teardown or storage-class migration) does not
immediately delete the data volume:

```bash
# Find the PV name bound to the agentpulse-data PVC
PV_NAME=$(kubectl -n agentpulse get pvc agentpulse-data -o jsonpath='{.spec.volumeName}')

# Patch reclaim policy
kubectl patch pv "$PV_NAME" -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'

# Verify
kubectl get pv "$PV_NAME" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}'
# Expected output: Retain
```

Do this once, immediately after the first `kubectl apply`. The PVC manifest
carries an annotation as a reminder; the annotation has no runtime effect.

---

## NetworkPolicy rationale (I-M3)

`10-networkpolicy.yaml` restricts **ingress** on port 3000 to three sources:

1. **Traefik namespace** — the sole external ingress point. Traffic from any
   other namespace or external IP that is not in the node CIDR is blocked.

2. **Node CIDR (`192.168.10.0/24`)** — kubelet liveness, readiness, and startup
   probes originate from the node IP, not from any namespace. On strict CNIs
   (Cilium with `host-firewall` enabled, Calico with `doNotTrack`) the
   NetworkPolicy is evaluated against node-sourced traffic. Without this
   `ipBlock` rule, probes are silently dropped, causing `CrashLoopBackOff`.
   **REPLACE `192.168.10.0/24` with your cluster's node CIDR** when deploying
   outside this homelab (edit `10-networkpolicy.yaml` before applying).

3. **Same-namespace `app: agentpulse` pods** — defense-in-depth for CNI plugins
   that enforce policy on loopback-bound traffic; preserves the preStop drain
   call to `localhost:3000`.

**Egress is intentionally unrestricted** (S-21, option a). agentpulse needs
to reach:

- Kubernetes DNS (`kube-dns` in `kube-system`)
- Authentik OIDC endpoints (in-cluster: `authentik` namespace)
- Anthropic API (`api.anthropic.com`)
- Telegram API (`api.telegram.org`)
- Synology NFS (P11, LAN IP)
- User-configured notification webhooks (arbitrary HTTPS)

Enumerating these as static CIDR/port egress rules is brittle — endpoints
rotate IPs and differ per deployment. Revisit with FQDN-based egress policy
(requires a CNI plugin that supports it, e.g. Cilium) if a stricter posture
is needed.

---

## IngressRoute rate-limit audit

The `agentpulse-ratelimit-public` middleware (100 req/min average, 200 burst)
is applied to exactly these 6 paths:

| Path | Middleware |
|------|-----------|
| `/api/v1/channels/telegram/webhook` | `agentpulse-ratelimit-public` |
| `/setup.sh` | `agentpulse-ratelimit-public` |
| `/setup-relay.sh` | `agentpulse-ratelimit-public` |
| `/install-local.sh` | `agentpulse-ratelimit-public` |
| `/install-local.ps1` | `agentpulse-ratelimit-public` |
| `/api/v1/csp-report` | `agentpulse-ratelimit-public` |
| `/api/v1/pair` | `agentpulse-ratelimit-public` |

**Explicitly excluded** from rate limiting:
- `/api/v1/hooks` — in-process per-key limiter (P7); always-200 contract
- `/api/v1/hooks/status` — same
- `/api/v1/hooks/usage` — per-key and per-session in-process limiters (429 with `Retry-After`)

**Also without an edge rate limit**: `/api/v1/auth/change-password` and
`/app-api/v1/auth/change-password`, exempt from forwardauth for the reason
in `FORWARDAUTH.md` ("Why change-password stays off forwardauth"), the same way
login and signup are today. The handler requires a valid session and limits
failed current-password attempts to 5 per account per 15 minutes, in memory per
replica.

**Explicitly blocked** (no rate limit, returns 503 via non-existent service):
- `/api/v1/internal/*` — loopback-only endpoint that also refuses any request carrying `Origin`, `Sec-Fetch-*` or a non-JSON `Content-Type` (403 `bad_origin`); Traefik deny rule is defense-in-depth

Audit command (run after `kubectl apply`):
```bash
kubectl get ingressroute -n agentpulse -o yaml \
  | yq '.items[].spec.routes[] | {match: .match, middlewares: [.middlewares[].name]}'
```

Expected: each of the 6 paths above shows `agentpulse-ratelimit-public`; hook
paths show no middleware; `/api/v1/internal` has no IngressRoute match (only
the deny-service rule).

---

## DB-ready gate (S-24)

`GET /api/v1/health` returns `503` with `{"status":"starting","dbReady":false}`
until `initializeDatabase()` completes all migrations. The k8s `startupProbe`
polls this endpoint with a 150-second budget (30 attempts × 5s). Only after
`markDbReady()` fires does the endpoint return `200`. This prevents the
`livenessProbe` from passing early and SIGKILLing the pod mid-migration.

---

## Detecting a split SQLite deployment (hosts-visibility fix)

The base manifest here is `replicas: 1` / `strategy: Recreate` precisely
because SQLite is a local file with no cross-instance coordination (see the
repo CLAUDE.md "Single-replica constraint"). If that constraint is ever
violated outside this repo's own manifests (e.g. a hand-edited `replicas: 2`,
or an equivalent ECS/Compose scale-out), each instance gets its own
independent local database file, and state written against one instance
(a registered supervisor, a session, a setting) is invisible from another.

`GET /api/v1/health` now reports `instance: { dbFingerprint, dialect }` — a
short, non-reversible fingerprint of the backing database derived from its
`installation_id` (never the raw id itself, and derived with a different
salt than telemetry.ts uses, so it can't be correlated against a telemetry
ping). On Postgres every replica shares one database, so this is always a
single stable value — correct by construction, no replica-count detection
needed. On SQLite, two instances report two different fingerprints. The
dashboard polls this on an interval and raises a persistent warning banner
the moment it observes more than one. The server also logs a best-effort
boot-time warning when it detects it's running on SQLite under an
orchestrator that commonly scales to >1 replica (`ECS_CONTAINER_METADATA_URI`
or `KUBERNETES_SERVICE_HOST` set).

---

## Why we pin Hono to a minor version

`package.json` pins Hono with a tilde (`~4.7.0`) rather than a caret (`^4.7.0`).
This pins to the `4.7.x` patch series and blocks silent minor-version upgrades.

Hono's root-route mount behavior has shifted across minor versions in the past —
a `^` bump can change how nested router prefixes are resolved, breaking the API
mount point at `/api/v1/`. The `~` pin ensures that `bun install` only pulls in
patch-level security/bug fixes. Upgrade to a new minor intentionally by bumping
the version string and running `bun run typecheck` + the full test suite.

`react-markdown` is pinned (`~10.1.0`) for the same reason: the v10 series
removed `rehype-raw` and changed how raw HTML is handled. A silent upgrade to a
hypothetical v11 that reintroduces raw-HTML processing would reopen the XSS
surface that the `~10.x` pin closes.

---

## Postgres overlay

A Kustomize overlay that switches AgentPulse from SQLite to PostgreSQL is in
`deploy/overlays/postgres/` (one directory above `deploy/k8s/`; placed there to
avoid a kustomize cycle-detection error when the overlay references the base).

What the overlay does:

- Sets `DATABASE_URL` from a filled-in `secret-patch.yaml` (gitignored; never commit real values).
- Adds `AGENTPULSE_PG_POOL_MAX` to the deployment (default 10; tune for your Postgres `max_connections` and replica count).
- Removes the `backup-sidecar` container and the `agentpulse-backups` PVC (SQLite-only).
- Switches the deployment strategy to `RollingUpdate` (safe with Postgres because migration
  serialization uses a session-level `pg_advisory_lock` on the migration client's own connection).

**Pre-flight**:

```bash
# 1. Verify context
kubectl config current-context   # should be your target cluster

# 2. Create database and user (on your Postgres host)
psql -h your-postgres-host -U psadmin \
  -c "CREATE USER agentpulse WITH PASSWORD '<password>';"
psql -h your-postgres-host -U psadmin \
  -c "CREATE DATABASE agentpulse OWNER agentpulse ENCODING 'UTF8' \
      LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;"

# 3. Fill in credentials (DO NOT COMMIT)
cp deploy/overlays/postgres/secret-patch.yaml.example \
   deploy/overlays/postgres/secret-patch.yaml
# Edit: set DATABASE_URL to postgres://agentpulse:<pw>@host:5432/agentpulse?sslmode=require
kubectl apply -f deploy/overlays/postgres/secret-patch.yaml -n agentpulse

# 4. Render and verify
kubectl kustomize deploy/overlays/postgres/

# 5. Apply
kubectl apply -k deploy/overlays/postgres/
```

**Rolling deploy semantics**: AgentPulse acquires `pg_advisory_lock(2850603287)` (session-level, on
the dedicated migration connection) before running Drizzle migrations. Two replicas booting
simultaneously serialize on this lock; the second waits until the first finishes migrating and
releases the lock. No external coordination is needed.

**Not everything is safe to roll**: the advisory lock covers migrations only. The
hook rate limiter, the per-owner session-creation limit, the key-mint limit, the
password-change failure limit and the stats scan queue are per-process memory
(N replicas make each N times looser; a rolling deploy briefly doubles them). See
"Upgrading to Postgres migrations 0007 and 0009" above.

**Connection pool tuning**: `AGENTPULSE_PG_POOL_MAX` (integer [1, 100], default 10). For a single
replica: `max_connections / 2` is a safe starting point. Scale down proportionally for multiple
replicas sharing the same Postgres instance.

See `deploy/overlays/postgres/README.md` for the full checklist, post-switch cleanup steps, and
notes on the SQLite PVC lifecycle.

---

## Forwardauth SSO setup

AgentPulse SSO works with any forwardauth-capable identity provider — Authentik
(default), Authelia, oauth2-proxy, Pomerium, or Cloudflare Access.

The base manifests include four Traefik middlewares for SSO in `06-middleware.yaml`:

| Middleware | Role |
|---|---|
| `agentpulse-strip-client-forwardauth` | Strips any client-supplied IdP headers before forwardauth runs |
| `agentpulse-strip-client-authentik` | **Deprecated alias** — same spec; kept until v0.8.0 so existing overlays referencing the old name continue to work. Removed in v0.8.0. |
| `agentpulse-forwardauth` | IdP validates the session and injects identity headers |
| `agentpulse-inject-verify` | Traefik adds the `FORWARDAUTH_TRUST_SECRET` as a verify header after forwardauth passes |

The protected catch-all route in `07-ingressroute.yaml` applies the new-named middleware
(and `agentpulse-forwardauth` and `agentpulse-inject-verify`) in order. AgentPulse's trust
gate (`src/server/auth/middleware.ts`) verifies the trust header against
`FORWARDAUTH_TRUST_SECRET` before admitting the forwardauth-asserted identity.

**Quick setup**:

1. Generate a shared secret: `openssl rand -hex 32`
2. Add it to `agentpulse-secrets` as `FORWARDAUTH_TRUST_SECRET`.
3. Inject the same value into the `agentpulse-inject-verify` Middleware via a private overlay
   (do not commit it to the base manifests — the base uses an empty placeholder).
4. Apply your overlay and restart agentpulse.

See `deploy/k8s/FORWARDAUTH.md` for the full setup steps, provider-specific header
configuration, middleware ordering rationale, and secret rotation procedure.

**Public routes that bypass forwardauth**: the IngressRoute defines unprotected rules for paths that
must be reachable without an SSO session: `/api/v1/health`, `/api/v1/ready`, `/api/v1/hooks`,
`/api/v1/hooks/status`, `/api/v1/hooks/usage`, `/assets/*`, `/api/v1/auth/{me,login,logout,signup}`, Telegram webhook,
setup scripts, and `/api/v1/supervisors/*`. The supervisor surface bypasses SSO because
supervisor agents run on remote machines and cannot hold an SSO session — per-endpoint
`requireSupervisorAuth()` is the auth boundary there.

---

## Known limitations

**Image signing (cosign)**: container images are not signed with cosign.
Acceptable for homelab use where the image registry (`ghcr.io/jstuart0`) is
controlled by the operator. Admission-time signature verification via Sigstore
policy-controller is a future hardening item if the deployment posture requires it.

**503 during boot**: monitoring systems will observe a brief 503 window (up to
150 s) while the `startupProbe` runs and DB migrations complete. This is
intentional — the health gate prevents premature traffic routing before the DB
is ready. Alert thresholds should account for this boot window (e.g. alert only
after sustained 503 beyond 180 s, or suppress alerts during the first 3 min
post-deploy).

**SHA-pinned image must be updated before `kubectl apply`**: `04-deployment.yaml`
pins the image to a specific commit SHA (`image: ghcr.io/jstuart0/agentpulse:<sha>`).
This SHA is a placeholder showing the convention. Before applying, run
`./scripts/build-and-push.sh` and update the `image:` field to the printed SHA,
or apply via the homelab overlay which overrides this field per deployment.

## Upgrading to migration 0012 (SQLite and Postgres): watcher modes

`drizzle/sqlite/0012_watcher_modes.sql` and `drizzle/postgres/0012_watcher_modes.sql`
add columns to `watcher_configs`, `watcher_proposals` and `ai_hitl_requests`, create
`ai_watcher_reports` and `ai_dispatch_audit` (the audit table has no foreign keys and
triggers that make it append-only), and add the missing watcher-run indexes on SQLite.
Everything is `IF NOT EXISTS` and the new columns are nullable or defaulted. Existing
`watcher_configs` rows get Continue on and Notify off through the column defaults.

**A one-shot cleanup runs at the first boot** (guarded by the `ai.maintenance.watcherCleanupV1`
setting, and logged as one `watcher_maintenance` line). It is **irreversible**:

- it deletes the no-op `ai_watcher_runs` rows the old every-event listener left behind
  (succeeded, with no trigger event and no proposal; batched, so a large table takes a
  while), keeping any run during which its session made a proposal;
- it switches every `auto` watcher to `ask_on_risk` and clears its confirmation;
- it closes every open HITL request (nothing created before the release can be sent).

**Take a database backup before deploying.** Before the first boot with this version,
`SELECT count(*) FROM ai_watcher_runs WHERE trigger_kind = 'manual' AND trigger_event_id IS NULL AND proposal_id IS NULL AND status = 'succeeded'`
tells you roughly how many rows to expect to be removed.

The watcher keeps its wake timers, its queue of boundaries and its in-flight set in
process memory, so the Deployment must stay at **one replica**.

## Upgrading to migrations 0018 and 0019 (SQLite and Postgres): supervisor offline outbox

`drizzle/sqlite/0018_managed_delivery.sql` and `drizzle/postgres/0018_managed_delivery.sql`
add a nullable `events.occurred_at` column (when a supervisor says a managed event
happened; display only) and create `managed_delivery_receipts`, one row per accepted
managed events delivery, with a cascade foreign key to `sessions.session_id`, a unique
index on `(session_id, receipt_key)` and an index on `created_at`. `0019_supervisor_outbox_state.sql`
adds a nullable `supervisors.outbox_state` column. Both dialects' folders now end at `0019`.
Unlike the index migrations above, these are plain `CREATE TABLE` and `ADD COLUMN`; existing
SQLite installs on the legacy `initializeDatabase()` path get the same objects through its
additive steps, with `IF NOT EXISTS`.

**Postgres lock.** `ALTER TABLE events ADD COLUMN` takes a brief `ACCESS EXCLUSIVE` lock on
`events` (a nullable column with no default is not a table rewrite, but the statement queues
behind any long-running query on the table and holds up the queries behind it while it waits),
and the new table's foreign key takes a brief lock on `sessions`. The migrator runs all pending
migrations in one transaction, so those locks are held until the whole batch commits. To make
the migration fail fast instead of waiting behind a long query, set `lock_timeout` for the
migrating role for the deploy (for example `ALTER ROLE <app role> SET lock_timeout = '10s'`, and
reset it afterwards): a timeout rolls the batch back and the migration fails, and boot with it; the next start
retries.

**What the receipts table costs.** Every non-empty managed events batch a supervisor sends
writes one receipt row, and the retention pass deletes receipts older than 72 hours on every tick, even when
`eventsRetentionDays` is off. Watch `retention.lastRun.receiptsDeleted` on `GET /api/v1/health`.
The prune is not under the Postgres advisory lock, so more than one replica may run it at once;
that is harmless (the loser finds the rows gone). Deleting a session deletes its receipts.

**Upgrade order.** Upgrade the server before the supervisors. An older server ignores the
delivery id, the replay header and `occurredAt` that a new supervisor sends, so replays are
de-duplicated only against the newest 50 stored events of the session.

**Rollback.** Rolling the server back below `0018` leaves `managed_delivery_receipts` and the
new columns in place; an older server never prunes the table, so drop it by hand once you are
sure you are not going forward again (`DROP TABLE managed_delivery_receipts;`). The columns are
harmless.

**Per-process limits.** At most four replay requests are worked on at once in a process, and two
from one supervisor; the rest are answered `503 busy` with `Retry-After: 2`, which a supervisor
retries. With N replicas the cap is N times as large. Live reports are never refused.

## Upgrading to migration 0020 (SQLite and Postgres): managed Codex approvals

`drizzle/sqlite/0020_codex_approvals.sql` and `drizzle/postgres/0020_codex_approvals.sql` create two
tables and no column on an existing one: `codex_approvals` (one row per command or file-change
request from a managed Codex session, with a cascade foreign key to `sessions.session_id`) and
`codex_approval_audit` (append-only, no foreign keys, outside event retention). Both dialects'
folders now end at `0020`. Plain `CREATE TABLE`; on Postgres the foreign key takes a brief lock on
`sessions`, so the `lock_timeout` advice under the `0018`/`0019` section applies. Existing SQLite installs on the legacy
`initializeDatabase()` path get the same tables and triggers through its additive steps.

**Backup first.** The migration is forward-only. Take a `sqlite3 .backup` copy (or the backup
sidecar's snapshot) before deploying, and confirm the copy opens.

**Upgrade order.** Server first, then supervisors. An older server doesn't answer `serverFeatures`,
so a new supervisor declines every approval itself; an older supervisor never reports one, so the
card says to update the supervisor. Upgrading supervisors also moves managed Codex from a local
WebSocket listener to stdio: after upgrading, kill any `codex app-server --listen` process an older
supervisor left behind. The supervisor must reach the server over https (or loopback) to answer
approvals.

**What the audit table is.** Every answer is written to `codex_approval_audit` in the answer's
transaction: who, which hash, which decision, and later the outcome. Triggers refuse deletes and any
update except finalizing `outcome` once. Deleting a session deletes its approvals (and with them the
command text) but not the audit; a pending audit row for a deleted session is finalized as
`session_deleted` (or `session_deleted_after_issue` when an accept had been issued, which may have
run). The triggers stop the application, not a database owner: running the application as a role
that does not own the tables and cannot `DROP` them is deployment posture, as for every other
table, and this feature doesn't change it.

**Rollback.** Redeploy the previous image. Both tables and their triggers stay and are never read
by older code; leave them, since the audit is the record of who approved what. If you must remove
them, `DROP TABLE` works despite the triggers, and a later re-upgrade then also needs the migration's
row removed from the journal. Supervisors on a new build see no `serverFeatures` from the older
server and go back to declining; **a supervisor rolled back to an older build returns to the local
WebSocket listener.** An older server has no sweep, and its boundary events clear every wait id, so a session
that was waiting on an approval when you rolled back can stay WAITING until its next boundary event
(its next prompt or stop) or until it is archived; marking it seen doesn't clear a permission wait.

**Per-process limits.** The report (240 a minute) and sync (120 a minute) limiters are per host and
per process, so with N replicas a host is admitted N times as many. Creation caps (32 open per session, 60
created per 10 minutes per session, 64 open per host) are counted from rows and hold across replicas.
The wait's id list is updated by a read-modify-write in each process; under `RollingUpdate` a
concurrent write can briefly restore a cleared id, and the next sweep repairs it.

## Upgrading to migration 0021 (SQLite and Postgres): control-history index

Migration `0021_control_actions_session_index` adds `idx_control_actions_session` on `control_actions(session_id)`.
Legacy SQLite installs already had it (the legacy init creates the same name), so nothing changes for them; fresh
SQLite installs and every Postgres install now get it too. Every read of a session's control history, and the
session detail's lookup of the newest continued Claude session (AGEN-117), seeks by it; without it each of those
scans the table (about 90 ms at 500,000 rows).

It is a plain `CREATE INDEX IF NOT EXISTS`, which takes a write lock on `control_actions` while it builds. On a
Postgres table with many rows, pre-create it without blocking writes before rolling out; the migration then finds
the name and does nothing:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_control_actions_session ON control_actions USING btree (session_id);
```

Rollback is safe: the index is additive and can stay.

### Release checklist: Codex approvals

Run this on every Codex release you want supervisors to answer approvals for, and when you touch the
approval code:

1. `bun scripts/codex-approvals-live.ts --real --work <scratch directory>` against the new Codex
   (real model usage; a throwaway `CODEX_HOME` with only a copy of your `auth.json`, deleted at the end;
   `~/.codex` is not touched). It must exit 0. It checks the verdict is `supported`, an approved
   command ran with the arguments it showed, a declined one did nothing, file changes (an add, and one
   patch that updates, moves and deletes) land as shown or not at all, and no process in Codex's tree is
   listening while a request is pending or left after stop. It also runs the `followup` scenario (AGEN-91):
   a prompt sent through `POST /sessions/:id/prompt` starts a second turn on the same Codex process and
   thread, with only `threadId` and `input` on the wire, and still asks for approval because the scenario
   launches `untrusted` / `workspace-write` (a follow-up that lost the thread's policy would run unasked and
   fail). `--only followup` runs just that scenario; an unknown `--only` id exits 2. Run both before
   releasing a change to prompt routing or to the supervisor's Codex turn handling.
   **Take over and resume (AGEN-115):** also run, once per Codex release,
   `bun scripts/codex-approvals-live.ts --real --work <scratch directory> --only bind-codex,recover-codex,bind-codex-daemon,bind-codex-directory`
   (it spends real usage; no terminal UI is started and nothing is killed by name). It must exit 0. `--hold-minutes 60` on
   `bind-codex-daemon` records how long Codex's background service keeps a thread held after its last client leaves. There is
   no manifest or environment change for this feature, and with `DISABLE_AUTH=true` it carries the same posture as approvals.
   **Claude Code forks (AGEN-117):** on every Claude Code release that moves the gate's range
   (`CLAUDE_VERSION_RANGE_TEXT` in `src/supervisor/providers/claude-protocol.ts`), and when you touch the fork, login-mode,
   approval or stop code, run the Claude canary (`scripts/claude-takeover-canary.ts`, started through `scripts/codex-approvals-live.ts`) with a real API key in the environment of the command only (never a file or
   an argument): `ANTHROPIC_API_KEY=... bun scripts/codex-approvals-live.ts --real --only claude --login key --work <scratch directory>`
   and the same with `--login helper` (the helper login puts the key under another name that an `apiKeyHelper` in the
   throwaway user settings prints, which is what makes the fork pick `ask`). It spends a few cents on the cheapest model
   under a total cap (`--cap-usd`, default 1.9), starts Claude only under a throwaway `HOME` and `CLAUDE_CONFIG_DIR`, and
   signals only pids it started or processes naming its exact config directory. It must exit 0 (1 failure, 3 `instrumentInvalid`:
   the run measured nothing, run it again). Then `--mutate all` once: each break must fail its one named expectation, else the
   exit is 4 (`mutationSurvived`: a check that can't fail, or a layer the break didn't disable) or 5 (`mutationInvalid`).
   The **token login can't be automated** (it is your credential): run `oauth-check2.sh` with a `claude setup-token` token,
   logged in with and without `--restricted`, and compare `account` with the committed fixture before adding
   `CLAUDE_CODE_OAUTH_TOKEN` to `KNOWN_RESTRICTED_LOGINS`. Server first, then supervisors; migration `0021`
   (`idx_control_actions_session`, above) is the only schema change and can stay on rollback.
2. A new approval shape that passes: add its hash to `SUPPORTED_CODEX_SHAPES` in
   `src/supervisor/providers/codex-protocol.ts` (`--schema-hash <generated schema directory>` in the same script prints it, from the output of `codex app-server generate-json-schema --experimental --out <dir>`), and
   record the new frames under `src/supervisor/providers/__fixtures__/`.
3. A version that misbehaves: add it to `BLOCKED_CODEX_VERSIONS` (one line). It declines from the next
   supervisor release.
4. The pull-request workflow `.github/workflows/codex-approvals-postgres.yml` must be green for any
   change under the approval paths.

### Release checklist: OpenCode observer (AGEN-141)

Run this on every OpenCode release you want the plugins to support, and when you touch the plugin, its installers or the
OpenCode event mapping. Nothing here changes the server schema or needs a manifest change; upgrade the server first, then
re-run the installers on each machine.

1. Fetch the new release, put its sha256 in `scripts/lib/opencode-canary-pins.ts` (a binary runs only when its hash is
   pinned), and run the live canary against both lines:
   `bun scripts/opencode-observe-canary.ts --product --v1-bin <1.x binary> --v2-bin <2.x binary> --v1-warm <dir holding the 1.x plugin SDK> --work <scratch directory>`.
   It uses a local stub model on loopback, a throwaway home and config, and signals only processes it started or ones naming
   its own data directory; it never touches your real OpenCode, `.agentpulse`, `.claude` or `.codex`. It must exit 0
   (1 failure, 3 the run measured nothing: run it again). `--measure` re-runs the measurement gates (G1 to G15).
2. `--mutate all` once more. It exits 5 by design today (`no-seen-set`, `per-instance-queue` and `no-terminal-hold` are
   `mutationInvalid`: real OpenCode doesn't reach their precondition); any other break must be killed, else exit 4.
3. If the event names or shapes moved, update `OpenCodeV1Event`/`OpenCodeV2Event` in `src/shared/types.ts`, the fixtures under
   `src/server/services/agents/__fixtures__/opencode/` and `OBSERVATIONS.md`, then run `bun run embed:opencode-plugin`.
4. Re-pin the tested range (1.19.5 and 2.2.6 today) in the README's OpenCode section and `CLAUDE.md`.
5. OpenCode 1.x's plugin-SDK wait (about 70 s offline at each start) is what the installers' gate avoids; re-measure it
   (`--measure --only g9b`) when 1.x changes how it fetches the SDK.

## Upgrading to migration 0024 (SQLite and Postgres): transcript sync cursors

Migration `0024_transcript_cursors` (AGEN-163) adds the table `transcript_cursors`: where the server's transcript sync
stands for each session (`ON DELETE CASCADE` to `sessions`). It is a new table with no data movement, so it is quick on
both dialects. Upgrade the server first. On Postgres the foreign key to `sessions` briefly takes `SHARE ROW EXCLUSIVE`
on `sessions` while it is added; on an empty new table that is momentary, but it does wait for open writes to
`sessions` to finish.

- **Behaviour change.** `AGENTPULSE_TRANSCRIPT_SYNC` defaults to `auto`: the sync runs in solo mode and not in team
  mode. Set `on` to keep reading transcripts in team mode, `off` to stop everywhere. Settings and `GET /instance` show
  what it is doing.
- **In a pod the sync sees only the pod's own home.** It reads `~/.claude`, `~/.codex` and `~/.agentpulse/exclude`
  there; a mounted transcript directory without the exclude file mounted beside it reports `rules_home_mismatch`.
- **Rollback.** Rolling the server back below `0024` leaves the table in place and unused; drop it by hand with
  `DROP TABLE transcript_cursors;`.

## Upgrading to migration 0022 (SQLite and Postgres): owner-only tool detail for continued sessions

Migration `0022_fork_tool_calls` adds the table `fork_tool_calls` (AGEN-123): what each tool call of a continued
Claude Code session ran (its input and output), kept for the session's owner or an admin to open on the session
page. It is a plain `CREATE TABLE` with a cascade foreign key to `sessions`, a unique key on
`(session_id, tool_use_id)` and two small indexes, all on an empty table, so it takes no lock worth planning
around. Legacy SQLite installs get the same table from the legacy init. Nothing reads or writes it until a
supervisor sends detail, so an upgraded server with older supervisors behaves as before.

- **`AGENTPULSE_SECRETS_KEY` is required for this feature.** The input and output are encrypted at rest with it
  (the scheme push send tokens use), so a database copy or a backup alone yields no tool text. Without the key
  the server advertises neither the `fork_tool_detail` server feature (supervisors then send nothing) nor the
  `forkToolDetail` capability, the routes answer `503 detail_unavailable`, and nothing is stored. Changing or
  losing the key makes the stored detail unreadable (a row then reads as having no text); detail is kept 7 days
  at most, so there is nothing to migrate.
- **Retention.** Detail is kept 7 days, or the event-retention window when that is positive and shorter
  (Settings → Session Configuration → Event Retention). The retention pass prunes it in batches of 1,000 and
  does so **even when event retention is off**; `GET /api/v1/health`'s `retention.lastRun.forkToolCallsDeleted`
  reports how many a pass removed. A row older than the cutoff is never served, even before the pass reaches
  it. Deleting a session deletes its detail.
- **Volume.** At most 2,000 calls are kept per session (the oldest go first) and at most 1,200 calls an hour are
  stored per session and at most 6,000 an hour per host across all its sessions (both counted in memory, per
  replica). A host may report 300 times a minute. Each detail read writes one `fork_tool_detail_read` audit line
  (who read which call), so a busy reader shows up in the logs.
- **Who can read it.** Only a signed-in person who owns the session or is an admin (an unowned session: admins).
  No API key of any scope can, an admin-owned or manage key included, and there is no MCP tool for it.
  `DISABLE_AUTH=true` counts every caller as a person, as for every other human-only route.
- **Upgrade order.** Server first, then supervisors, as for every supervisor feature: an older server never
  advertises `fork_tool_detail`, so a newer supervisor sends nothing to it.
- **Rollback.** Rolling the server back below `0022` leaves the table and its ciphertext in place and nothing
  prunes it. Drop it by hand when you are sure: `DROP TABLE fork_tool_calls;`.

## Upgrading to migration 0023 (SQLite and Postgres): session cookie record

Migration `0023_auth_session_cookie_secure` adds `auth_sessions.cookie_secure` (AGEN-161), a boolean that records
whether a browser session's cookie was issued with the Secure attribute. It is `NOT NULL DEFAULT false`: a
constant default, so Postgres 11 and later adds it without rewriting the table (a brief exclusive lock), and
SQLite alters it in place. The table is small, since rows are reaped at expiry. Legacy SQLite installs get the
same column from the legacy init.

- **Every browser session signs in again once.** Old rows read `false`, and a server that issues Secure cookies
  (a production build without `AGENTPULSE_INSECURE_COOKIES`) refuses a session that wasn't recorded as issued
  Secure, the first time it is used. AgentPulse can't tell which old sessions were Secure, so it retires all of
  them. ForwardAuth users are signed in again automatically; local accounts sign in again. API keys, MCP, phones
  and supervisors don't use these rows and are unaffected.
- **Rolling updates (Postgres overlay).** An old pod still accepts old sessions (and keeps their open
  WebSockets) until it exits, and inserts rows with the default `false`, which a new pod refuses. During the
  rollout a local user moving between old and new pods can be asked to sign in more than once; it stops when
  every pod runs the new release. The base deployment is `strategy: Recreate`, so it has no such window.
- **Plain http.** A production server reached over plain http sends a Secure cookie the browser drops, so local
  sign-in can't hold. Serve it over HTTPS. For a solo server on a trusted LAN only, `AGENTPULSE_INSECURE_COOKIES=true`
  turns Secure off (team mode refuses it). Do not set it behind TLS.
- **Rollback.** The column stays; older code ignores it and inserts `false`. Drop it by hand only if rolling the
  schema back below `0023`: `ALTER TABLE auth_sessions DROP COLUMN cookie_secure;`.

## Upgrading to migration 0025 (SQLite and Postgres): token usage and estimated cost (AGEN-164)

Migration `0025_session_usage` adds `session_usage` (one row per session, model and run, with token counters and an
estimated cost), `session_usage_runs` (receipts for additive reports), the nullable `supervisors.codex_rate_limits` column
and the index `idx_managed_sessions_provider_thread_id` (`CREATE INDEX IF NOT EXISTS`, so a large Postgres install may
create it out of band with `CONCURRENTLY` first). Both tables start empty and cascade with their session.

- **Upgrade order.** Server first, then supervisors: an older server never advertises `session_usage`, so a newer
  supervisor posts nothing to it.
- **Costs are estimates** from published list prices, never a bill. A model with no published price counts tokens only.
- **Retention.** Receipts are pruned by the retention pass even when event retention is off; usage rows are kept with
  their session.
- **Rollback.** Rolling back below `0025` leaves the tables in place; drop them by hand when sure.

## Upgrading to the analysis-reports migration (SQLite and Postgres; migration 0026)

AGEN-165 (Labs flag `analysisReports`, off by default). Four new tables, `analysis_consents`, `ai_analysis_quota`,
`ai_analysis_runs` and `ai_analysis_run_sessions`, and one trigger on `sessions`. The trigger,
`trg_sessions_owner_change_drops_analysis_consent`, deletes a session's analysis consent when its `owner_user_id`
changes; on Postgres it is a `plpgsql` function plus a trigger. Nothing existing is altered: `sessions` gains no
column, and the migration only creates tables and the trigger, so it takes no lock on a large table. A rollback below
this migration leaves the tables and the trigger in place; drop them by hand. Do not rebuild `sessions` on SQLite
without recreating the trigger (the migration tests assert it exists on the final schema).

## Upgrading to the work-log migration (SQLite and Postgres; migration 0027)

AGEN-166 (the daily work log, under the Labs flag `analysisReports`). It adds six columns to `ai_analysis_runs`
(`kind` default `'report'`, `worklog_date`, `worklog_timezone`, `no_sessions` default false, `schedule_key`,
`priority` default 1), a unique index on `schedule_key` (a null key never conflicts) and a lookup index on
`(kind, subject, worklog_date)`, plus two small tables, `analysis_worklog_settings` and `analysis_worklog_zones`.
Every column is added with a constant default or as nullable, so the table is not rewritten; `ai_analysis_runs` is
small (at most one active run per person and 90 days of history), so the index builds take no noticeable lock. A
rollback below this migration leaves the columns and tables in place; drop them by hand.

## Upgrading to migration 0028 (SQLite and Postgres): work-log editing

Migration `0028_analysis_worklog_edits` (AGEN-166) adds two tables, `analysis_worklog_edits` (the saved text) and
`analysis_worklog_standing` (which version of a day is in use), and one column, `ai_analysis_runs.last_edit_version`,
with a constant default of 0. The tables are new and empty and the column doesn't rewrite the table, so no lock is
worth planning around. Legacy SQLite installs get the same objects from the legacy init. Nothing is backfilled, and
only the server needs upgrading.

Saved edits are a person's own words, stored as typed: not encrypted and not masked. Database backups hold them,
including edits deleted after the backup was taken.

**Rollback. These steps permanently destroy every saved edit and every choice of version, for every user and every
day.** A build from before this migration leaves the new tables in place, but it removes a log's content (consent
withdrawn, a hidden run) without removing its edits, so text would stay in the database after a person withdrew
consent. The `DELETE` statements are a required part of the rollback:

1. Stop the new build (every replica).
2. Against the database (`psql`, or `sqlite3` on the SQLite file), run:

   ```sql
   DELETE FROM analysis_worklog_edits;
   DELETE FROM analysis_worklog_standing;
   ```

3. Start the previous build.

The second statement matters too: a choice left pointing at a deleted edit makes the day read as removed after a
later upgrade. Generated logs are not affected. If the first statement is skipped, upgrading again deletes the edits
of removed logs on the first retention pass, but they sit in the database until then. The empty tables and the column
can stay.

## Upgrading to migration 0029 (SQLite and Postgres): layout reports

Migration `0029_ui_layout_reports` (AGEN-188) adds two small tables, `ui_layout_reports` (one row per signed-in
person, API key, or the whole instance with auth off: which layout they last used, and for the Current layout which
session list) and `ui_layout_counters` (two counts, no ids), plus one index on `reported_at`. The tables are new and
empty and capped at 10,000 rows, so there is nothing heavy to plan around. Legacy SQLite installs get the same
objects from the legacy init. Nothing is backfilled, and only the server needs upgrading.

Rows older than 30 days are pruned by the retention pass even when event retention is off. With `DO_NOT_TRACK=1`,
`AGENTPULSE_TELEMETRY=off` or `AGENTPULSE_TELEMETRY_UI_LAYOUTS=off` set, nothing is collected and both tables are
emptied at boot and on each retention pass. A rollback below this migration leaves the tables in place; they hold no
sessions or text, and can be dropped by hand.

## Moving an existing SQLite install to Drizzle migrate (AGEN-67)

An existing SQLite install boots on the legacy init path by default. `AGENTPULSE_LEGACY_INIT=false` makes it boot
through Drizzle's `migrate()` instead. Drizzle decides what to run from `__drizzle_migrations`, and the legacy path
used to leave that table behind, so `migrate()` replayed migrations the database already had and failed with
`duplicate column name` or `table ... already exists`.

Both paths now reconcile that table first (`src/server/db/sqlite-migration-ledger.ts`). It replays the shipped
migrations into memory, compares your database with what each one creates (tables, columns, foreign keys, indexes,
trigger bodies), and records a migration only when its effects are really there. The legacy path does this on every
boot and never fails because of it. With the flag set to `false` the same check runs before `migrate()`, and the
server refuses to start, with a message and exit code 1 and without writing anything, when `migrate()` would replay
into a half-applied migration or when the ledger claims more than the schema shows. Each boot logs one line:
`[db] migration ledger (<mode>): verified through <tag>; recorded <n>; ...`. Postgres is unaffected.

**To switch an install over**

1. Stop the server. Back up the database file with its `-wal` and `-shm` files.
2. Upgrade to this release (0.11.0 or later) and start it once with the flag unset. Check the log for
   `verified through 0024_transcript_cursors`.
3. Set `AGENTPULSE_LEGACY_INIT=false` and restart. The ledger line should read `verified through 0024_transcript_cursors; recorded 0`.
4. To go back on the same release, unset the flag. To go back to an older release, restore the backup.

**Forced mode always checks the schema.** The legacy path skips the check when the ledger already sits at the
newest migration (it only adds rows, so there is nothing to protect). With the flag set to `false` the check runs
on every boot, because Drizzle would otherwise trust a ledger that overstates the schema and skip every migration.
On a current database it costs about 80 ms (the shipped migrations are replayed into memory once per process).
The check covers tables, columns, foreign keys, indexes, `CHECK` constraints, `STRICT` and generated columns,
triggers and leftover `__new_*` tables from an interrupted rebuild.

**One process per SQLite file.** The SQLite deployment is single-replica (`strategy: Recreate`) and the
reconcile assumes it. Two processes booting on one file with the flag set to `false` can race inside Drizzle's
`migrate()`: it reads its ledger before it starts its transaction, so the loser can replay a migration the winner
just applied, fail with `duplicate column name`, and roll back. The file stays sound and the next boot works, but
don't start a second process on the same file during an upgrade.

**If a boot stops with a ledger error.** Read the message: it names the migration and the objects. Either restore the
backup, or boot once on this release with the flag unset: that creates what is missing and records the ledger, and a
later boot with the flag set then works. If the message names an object that exists with the wrong shape (a column
with another type, an index with another definition), the legacy boot won't change it; restore the backup. Don't
edit `__drizzle_migrations` by hand: a wrong row makes Drizzle skip the migrations before it.

**What stays different on a legacy-built database.** The ledger comparison accepts three known differences: the
default `'{}'` on `sessions.metadata`, nullable text primary keys, and `ON DELETE CASCADE` on the `session_id` foreign
keys the post-boot rebuild adds. The legacy path also keeps a few things no migration creates (the vector delete
trigger, `idx_event_embeddings_model`, the HITL backfill); an install that moves to `AGENTPULSE_LEGACY_INIT=false`
keeps the ones it has and does not get new ones.

**Before the legacy init is removed.** This release is a required stop: an install that skips it has no ledger for
the removal release to rely on.
