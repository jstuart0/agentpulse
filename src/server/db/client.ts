import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle as drizzleBunSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
// Bug fix: Bun's require() returns the module namespace object for ESM-first
// packages; `require("postgres").default` is the function, not `require("postgres")`.
// Top-level ES default import resolves correctly on both Node and Bun.
import postgres from "postgres";
import { config } from "../config.js";
import { refreshSearchIndexStatus } from "../services/search/search-index-status.js";
import {
	ANALYSIS_DDL_SQLITE,
	ANALYSIS_WORKLOG_DDL_SQLITE,
	ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
} from "./analysis-ddl.js";
import { CODEX_APPROVAL_TRIGGERS_SQLITE } from "./codex-approvals-ddl.js";
import { FORK_TOOL_CALLS_DDL_SQLITE } from "./fork-tool-calls-ddl.js";
import {
	EVENTS_FTS_DDL,
	EVENT_TEXT_COALESCE_SELECT,
	FTS_BOOTSTRAP_SQL,
	FTS_INDEXED_EVENT_TYPES_SQL_LIST,
} from "./fts-ddl.js";
import * as schema from "./schema/index.js";
import { SESSION_CHILD_FK_TARGETS } from "./session-child-fks.js";
import { SESSION_USAGE_DDL_SQLITE } from "./session-usage-ddl.js";
import { describeLedgerReport, reconcileSqliteMigrationLedger } from "./sqlite-migration-ledger.js";
import { TRANSCRIPT_CURSORS_DDL_SQLITE } from "./transcript-cursors-ddl.js";
import { UI_LAYOUT_DDL_SQLITE } from "./ui-layout-ddl.js";
import { AI_DISPATCH_AUDIT_TRIGGERS_SQLITE, DEDUPE_OPEN_RUNS_SQL } from "./watcher-modes-ddl.js";

// Hand-written DDL shared with drizzle/sqlite/0012 (see watcher-modes-ddl.ts).
export { AI_DISPATCH_AUDIT_TRIGGERS_SQLITE, DEDUPE_OPEN_RUNS_SQL };

// ── getSqlite() boot-failure registry (Decision 28) ──────────────────────────
//
// When config.dialect === "postgres" and getSqlite() is called, every caller
// is registered here BEFORE throwing. At the end of initializeDatabase() any
// accumulated entries are flushed as a structured [postgres-port-todo] log,
// giving operators a complete inventory rather than one stack trace at a time.
// This surfaces Phase 3–4 work (remaining callers to port) during an actual
// Postgres boot attempt.

type UnportedSqliteCaller = {
	caller: string;
	timestamp: string;
	message: string;
};

const unportedSqliteCallers: UnportedSqliteCaller[] = [];

function registerUnportedSqliteCall(callerHint: string): void {
	unportedSqliteCallers.push({
		caller: callerHint,
		timestamp: new Date().toISOString(),
		message: "getSqlite() called on Postgres path — port this caller to Drizzle portable APIs",
	});
}

/**
 * Flush the boot-failure inventory to structured log output. Called at the
 * end of initializeDatabase() if any entries accumulated during boot.
 *
 * Prints one [postgres-port-todo] log entry per registered caller, then
 * throws a summary error so operators know where to find the porting work.
 * (Phase 3–4 will eliminate these callers; this registry makes them visible.)
 */
export function flushUnportedSqliteInventory(): void {
	if (unportedSqliteCallers.length === 0) return;
	for (const entry of unportedSqliteCallers) {
		console.error(
			`[postgres-port-todo] ${entry.timestamp} — getSqlite() called from: ${entry.caller} — ${entry.message}`,
		);
	}
	const count = unportedSqliteCallers.length;
	throw new Error(
		`[db] ${count} caller(s) invoked getSqlite() on a Postgres boot — see [postgres-port-todo] log entries above. These callers must be ported to portable Drizzle APIs (Phase 3–4 of the postgres-backend campaign).`,
	);
}

/**
 * Slice MIGR-HARDENING-1 (M-1): whitelist of error messages that are the
 * expected idempotent-replay path for SQLite when re-running:
 *   - `ALTER TABLE … ADD COLUMN existing` → "duplicate column name"
 *   - `CREATE TABLE …` (without IF NOT EXISTS)  → "table … already exists"
 *   - `CREATE INDEX …` (without IF NOT EXISTS)  → "index … already exists"
 *   - `CREATE TRIGGER …` (same shape) → "trigger … already exists"
 *
 * Anything else — syntax errors, type mismatches, FK violations from a
 * cascade rebuild, etc. — must surface so we don't silently boot with a
 * partially-applied schema. The cascade-FK rebuild path from DB-1 builds
 * a `__new` table fresh and never hits these messages on a clean run.
 */
export function isIdempotentMigrationError(message: string): boolean {
	return (
		/duplicate column name/i.test(message) ||
		/already exists/i.test(message) ||
		/index .+ already exists/i.test(message)
	);
}

/**
 * Postgres session parameters shared by EVERY postgres-js connection this
 * app opens (the main app pool below, and the dedicated single-connection
 * migration client further down). AGEN-24 percy review (TB10, item 1 —
 * Critical):
 *
 * `events.created_at` (and every other tsColumn) is TEXT rendered in the
 * connection's `TimeZone` GUC. Retention (and other callers — see
 * services/retention-service.ts, services/ai/digest-service.ts) compares
 * that text lexicographically against a cutoff computed in UTC. If the
 * server/database's default TimeZone is not UTC, `CURRENT_TIMESTAMP`
 * renders as local wall-clock text with an offset suffix (e.g.
 * "2026-09-30 08:00:00-04"), which can sort as "older" than a same-instant
 * UTC-computed cutoff — rows get judged early by the offset, or worse, a
 * fresh row can look older than a tight cutoff entirely.
 *
 * Spreading `PG_CONNECTION_OPTIONS` into every `postgres(url, {...})` call
 * makes postgres-js send `TimeZone` as a startup parameter, overriding the
 * database's default GUC for that session regardless of how the
 * server/database was provisioned. Every new row's created_at is then
 * always rendered "+00", so a UTC-computed cutoff compares correctly.
 *
 * This does NOT retroactively fix rows written before this pin was in
 * place under a non-UTC session TimeZone — those rows keep their
 * local-time-with-offset text. See CHANGELOG.md / deploy/k8s/README.md for
 * the upgrade note.
 */
export const PG_CONNECTION_OPTIONS = { connection: { TimeZone: "UTC" } } as const;

function createDatabase() {
	if (config.dialect === "postgres") {
		// Postgres path: build a postgres-js connection pool and wrap it with
		// drizzle-orm/postgres-js. Pool defaults are tuned for a single AgentPulse
		// pod; multi-replica deployments should tune AGENTPULSE_PG_POOL_MAX.
		//
		// Security (Decision xander-H1): the DSN is read from the env var and is
		// never echoed to logs. Do not log config.databaseUrl — it contains credentials.
		//
		// TLS: postgres-js defaults to ssl: false (plaintext) regardless of the
		// DSN scheme. Operators on untrusted networks must set sslmode=require (or
		// stronger) in the DATABASE_URL; the warning below fires if sslmode is
		// absent or set to a plaintext-permitting value.
		// xander mid-build H1: validate AGENTPULSE_PG_POOL_MAX before passing to
		// postgres-js. NaN, 0, negative values, or absurdly large values would
		// either crash the driver or DoS the upstream Postgres. Clamp to [1, 100]
		// with a default of 10; log a warning if the operator provided a bad value.
		const rawPoolMax = Number(process.env.AGENTPULSE_PG_POOL_MAX ?? 10);
		const max =
			Number.isInteger(rawPoolMax) && rawPoolMax >= 1 && rawPoolMax <= 100 ? rawPoolMax : 10;
		if (process.env.AGENTPULSE_PG_POOL_MAX && max !== rawPoolMax) {
			// M3: sanitize env var echo — strip newlines, cap to 50 chars.
			const sanitized = String(process.env.AGENTPULSE_PG_POOL_MAX)
				.replace(/[\r\n]/g, "\\n")
				.slice(0, 50);
			console.warn(
				`[db] AGENTPULSE_PG_POOL_MAX=${sanitized} is invalid (must be integer in [1, 100]); falling back to ${max}`,
			);
		}
		// H1: surface a security warning when TLS is disabled, degraded, or absent
		// in the DSN. postgres-js does NOT enable TLS by default — if sslmode is
		// omitted from the DSN, connections are plaintext unless the server forces TLS.
		//   sslmode=disable   — explicit plaintext
		//   sslmode=allow     — falls back to plaintext if server won't TLS
		//   sslmode=prefer    — tries TLS but falls back to plaintext
		//   (sslmode absent)  — postgres-js sends plaintext by default
		// Use sslmode=require or sslmode=verify-full outside of a fully-trusted
		// local network (e.g. loopback / unix socket). The warning is loud but
		// non-fatal so local dev / homelab loopback deployments are not blocked.
		const sslModeMatch = config.databaseUrl.match(/[?&]sslmode=(disable|allow|prefer)\b/);
		if (sslModeMatch) {
			console.warn(
				`[security] DATABASE_URL contains sslmode=${sslModeMatch[1]} — Postgres credentials and traffic may be transmitted in plaintext. Use sslmode=require or stronger outside of a fully-trusted local network.`,
			);
		} else if (!/[?&]sslmode=/.test(config.databaseUrl)) {
			// No sslmode specified at all — postgres-js defaults to plaintext.
			console.warn(
				"[security] DATABASE_URL has no sslmode parameter — postgres-js defaults to plaintext (ssl: false). " +
					"Add sslmode=require (or stronger) to encrypt traffic outside of a fully-trusted local network. " +
					"This warning is suppressed once sslmode is present in the DSN.",
			);
		}
		const sql = postgres(config.databaseUrl, {
			max,
			idle_timeout: 30,
			connect_timeout: 10,
			...PG_CONNECTION_OPTIONS,
		});
		const pgDb = drizzlePostgresJs(sql, { schema });
		// Phase 1 bridging: DbClient.db is typed as the SQLite adapter (the only
		// backend that runs today). The Postgres adapter is cast here; Phase 2a
		// unifies the types once the schema directory split is complete.
		const db = pgDb as unknown as ReturnType<typeof drizzleBunSqlite<typeof schema>>;
		// The Postgres path has no raw sqlite handle — getSqlite() will
		// register callers into the boot-failure registry and throw.
		return { db, sqlite: null };
	}

	// SQLite path (default) — unchanged from the original implementation.
	const dbPath = config.sqlitePath;
	const dir = dirname(dbPath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const sqlite = new Database(dbPath);
	// SQLite WAL requires local block storage. Do NOT relocate the database
	// to a network filesystem (NFS, network-mounted Ceph, etc.) — WAL
	// shared-memory semantics break and corruption is silent. See:
	// https://www.sqlite.org/wal.html#noshm
	// Durability strategy in this deployment: scheduled VACUUM INTO snapshot
	// to operator's NFS via in-pod backup-sidecar in
	// deploy/k8s/04-deployment.yaml; runbook in deploy/k8s/BACKUP-RESTORE.md.
	// Block + retry for up to 5s on transient SQLITE_BUSY (e.g. a concurrent
	// writer committing while a secondary reader — like the FTS backend —
	// tries to prepare a statement). Without this, short read races surface
	// as immediate 500s in /api/v1/search and similar paths. Set first, so the WAL pragma
	// itself waits out a second process opening the file at the same moment
	// (SQLITE_BUSY_RECOVERY) instead of failing boot.
	sqlite.exec("PRAGMA busy_timeout = 5000;");
	sqlite.exec("PRAGMA journal_mode = WAL;");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	return { db: drizzleBunSqlite(sqlite, { schema }), sqlite };
}

// ── Lazy DB initialization ────────────────────────────────────────────────────
//
// The singleton is initialised on first call to getDb() / getSqlite() rather
// than at module load time. This makes the module side-effect-free, which:
//
//   1. Lets app.ts be imported in isolation for route-introspection / testing
//      without opening the on-disk SQLite file.
//   2. Lays cleaner ground for the Postgres backend epic — async constructors
//      need an explicit init call, not import-time side effects.
//
// index.ts calls initializeDatabase() explicitly during boot before any
// request can arrive, so the first-call cost is not in the hot path.
//
// Phase 1 bridging type: the runtime db is one of two adapters. TypeScript
// cannot resolve the union because the two adapters have incompatible method
// signatures. We type the client as the SQLite adapter (the only backend that
// runs today) and suppress the type check for the Postgres branch, which is
// a non-callable no-op until Phase 2a unifies the schema types.
type DbClient = {
	db: ReturnType<typeof drizzleBunSqlite<typeof schema>>;
	sqlite: Database | null;
};

let _client: DbClient | null = null;

/**
 * Returns the shared Drizzle database instance, initialising it on first
 * call. Callers must invoke this inside handler/service bodies, NOT at
 * module scope (that would defeat lazy init).
 */
export function getDb() {
	if (!_client) _client = createDatabase();
	return _client.db;
}

/**
 * Returns the raw bun:sqlite handle for callers that need lower-level access
 * than Drizzle exposes (FTS5 MATCH queries, pragma reads, ad-hoc maintenance).
 * Share this rather than opening a second `new Database(…)` — a second
 * connection fights the first one for the WAL snapshot and surfaces as
 * intermittent "no such table" / SQLITE_BUSY errors under load.
 *
 * On the Postgres path: registers the caller into the boot-failure inventory
 * (Decision 28) and throws. Phase 3–4 will port remaining callers.
 */
export function getSqlite(): Database {
	if (!_client) _client = createDatabase();
	if (config.dialect === "postgres") {
		// Capture caller hint from the stack. stack[0] = Error, stack[1] = here,
		// stack[2] = actual caller. Graceful fallback if stack is unavailable.
		const stack = new Error().stack?.split("\n") ?? [];
		const callerHint = stack[2]?.trim() ?? "unknown caller";
		registerUnportedSqliteCall(callerHint);
		throw new Error(
			"getSqlite() is not available on the Postgres backend. " +
				"Port this caller to portable Drizzle APIs (see [postgres-port-todo] log entries).",
		);
	}
	return _client.sqlite as Database;
}

export type Db = ReturnType<typeof getDb>;

/**
 * Initialize database schema. On the SQLite path, operates on the shared
 * bun:sqlite handle by default; tests/utilities can pass an alternate handle.
 * On the Postgres path, the function is a no-op for schema initialization
 * (Drizzle-kit manages migrations); it exists to flush the boot-failure
 * registry so operators see all unported getSqlite() callers at once.
 *
 * Async since Phase 1 (Decision 15). The SQLite path remains internally
 * synchronous; the async wrapper is a no-op there. index.ts awaits this call
 * before markDbReady() so the health-check gate is unchanged.
 *
 * Idempotent: safe to call multiple times. CREATE TABLE / CREATE INDEX use
 * IF NOT EXISTS, the migrations array is built from ALTER TABLE / CREATE
 * statements that the catch-and-continue loop tolerates as no-ops, and the
 * cascade-FK rebuild self-skips when the FK is already in place.
 *
 * This is the explicit eager-open caller used by index.ts boot. Calling it
 * also ensures _client is populated before any handler fires.
 */
/**
 * Resolve the Drizzle migrations folder path for the given dialect.
 *
 * Resolution order:
 *   1. `<cwd>/drizzle/<dialect>` — works in dev (bun run dev:server) and
 *      in the Docker runner where WORKDIR=/app and drizzle/ is COPY'd in.
 *   2. `<import.meta.dir>/../../../drizzle/<dialect>` — fallback for compiled
 *      dist bundles where import.meta.dir resolves into dist/server/.
 *
 * Throws a clear error if neither path exists so operators know what to fix
 * (usually a missing `COPY drizzle/ ./drizzle/` in the Dockerfile).
 */
function resolveMigrationsPath(dialect: "sqlite" | "postgres"): string {
	const cwdPath = join(process.cwd(), "drizzle", dialect);
	if (existsSync(cwdPath)) return cwdPath;
	const distPath = join(import.meta.dir, "../../../drizzle", dialect);
	if (existsSync(distPath)) return distPath;
	throw new Error(
		`[db] Drizzle migrations folder not found for dialect "${dialect}". Checked:\n  ${cwdPath}\n  ${distPath}\nRun "bun run db:generate" to generate baselines, or ensure the Dockerfile includes "COPY drizzle/ ./drizzle/".`,
	);
}

export async function initializeDatabase(handle?: Database): Promise<void> {
	// ── Postgres path ──────────────────────────────────────────────────────────
	if (config.dialect === "postgres") {
		// Ensure the Postgres singleton is created.
		if (!_client) _client = createDatabase();

		// Import Postgres migrator lazily to avoid pulling postgres-js into the
		// SQLite build path (it may not be installed in minimal installs).
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const migrationsFolder = resolveMigrationsPath("postgres");

		// Advisory lock id: 0xA9E1A917 = 2850603287 (decimal)
		// Derived from "AGE1A917"; stable across processes; 32-bit safe so it
		// passes as a JS number (well within Number.MAX_SAFE_INTEGER = 2^53-1).
		// Decision 24: no BigInt needed.
		const lockId = 2850603287; // 0xA9E1A917

		// C2 — Connection-affinity fix: open a DEDICATED single-connection
		// postgres-js client for the migration sequence.
		//
		// Why a dedicated connection, not the shared app pool?
		//   pg_advisory_lock() is SESSION-level: it is held for the lifetime of
		//   the physical database connection, not tied to a transaction boundary.
		//   A Drizzle pool wrapper (max > 1) may route pg_advisory_lock,
		//   migrate() internals, and pg_advisory_unlock to three DIFFERENT
		//   physical connections. On connection A the lock is acquired; migrate()
		//   runs on connection B (which holds no lock); the unlock fires on
		//   connection A. Two racing pods can therefore both run migrations
		//   simultaneously — defeating mutual exclusion entirely.
		//
		//   Opening max:1 guarantees all three calls land on the same physical
		//   connection, so the session-level lock is held across the entire
		//   acquire → migrate → unlock sequence. The second pod blocks on
		//   pg_advisory_lock until the first finishes and closes its client,
		//   then sees all migrations already applied via __drizzle_migrations
		//   and skips them cleanly.
		//
		//   The main app pool (max: configurable) is opened AFTER migration
		//   completes and stored in _client for normal request traffic.
		const migrationPgClient = postgres(config.databaseUrl, {
			max: 1, // single connection — guaranteed session-level lock affinity
			idle_timeout: 5,
			connect_timeout: 10,
			...PG_CONNECTION_OPTIONS,
		});
		const migrationDb = drizzlePostgresJs(migrationPgClient, { schema });
		const migrationConn = migrationDb as unknown as Parameters<typeof migrate>[0];
		try {
			await (migrationDb as unknown as { execute: (q: unknown) => Promise<unknown> }).execute(
				sql`SELECT pg_advisory_lock(${lockId})`,
			);
			try {
				await migrate(migrationConn, { migrationsFolder });
			} finally {
				await (migrationDb as unknown as { execute: (q: unknown) => Promise<unknown> }).execute(
					sql`SELECT pg_advisory_unlock(${lockId})`,
				);
			}
		} finally {
			// Always close the single-connection migration client so the
			// connection is returned to Postgres and not leaked.
			await migrationPgClient.end();
		}

		// Open the main app pool AFTER migrations are complete.
		// _client may already be set (createDatabase() called above); re-use it.
		// The pool was created in createDatabase() and is now safe to use.

		// percy AGEN-27 review (TB17 item 3): log + cache trigram search-index
		// presence once at boot — migration 0006 can leave some/all of them
		// missing (pg_trgm unavailable, or events too large for the automatic
		// build). Never allowed to fail boot; refreshSearchIndexStatus()
		// swallows its own errors.
		await refreshSearchIndexStatus(_client.db as unknown as Db);

		console.log("[db] Database initialized (postgres)");

		// Flush the boot-failure inventory. Any getSqlite() calls that fired
		// during module-load time are logged and thrown here so operators see
		// the full list of unported callers at once (Decision 28 / Phase 3–4).
		flushUnportedSqliteInventory();
		return;
	}

	// ── SQLite path ───────────────────────────────────────────────────────────
	// Ensure the singleton exists so all subsequent getDb()/getSqlite() calls
	// return the same connection that was just opened and configured.
	if (!_client) _client = createDatabase();
	// On the SQLite path, _client.sqlite is guaranteed non-null. TypeScript
	// can't narrow the union here (it doesn't know we returned early for postgres
	// above), so we use a non-null assertion. The early-return guard above makes
	// this safe.
	const sqlite = handle ?? (_client.sqlite as Database);

	// ── Detect existing install (Decision 13) ─────────────────────────────────
	//
	// The `sessions` table is the canonical marker. It exists in every legacy
	// install (created by the original initializeDatabase) and will exist after
	// a fresh Drizzle-migrate install as well. The detection runs as the first
	// SQL statement after opening the DB.
	const existingRow = sqlite
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
		.get();
	const isExistingInstall = existingRow !== undefined && existingRow !== null;
	const forceDrizzle = process.env.AGENTPULSE_LEGACY_INIT === "false";

	if (isExistingInstall && !forceDrizzle) {
		// ── Legacy init path (Decision 13) ──────────────────────────────────
		//
		// Existing installs continue to use the original CREATE TABLE IF NOT
		// EXISTS + ALTER TABLE migration array + cascade rebuild + FTS bootstrap.
		// This keeps rolling upgrades non-breaking: no schema shape changes, no
		// risk of migration replay. Since AGEN-67 it also records, in
		// __drizzle_migrations, every migration whose effects the schema now has
		// (sqlite-migration-ledger.ts), without ever failing boot over it.
		//
		// INVARIANT: every existing-install boot that reaches Drizzle's migrate()
		// below reconciles that ledger first, in "forced" mode, whatever the env
		// var says. A source-scan test pins it (sqlite-migration-ledger.test.ts).
		//
		// Fresh installs (or AGENTPULSE_LEGACY_INIT=false) use the Drizzle path
		// below. The legacy init code stays alive for one release; Phase 8
		// (dexter L-2) tracks the removal, and the release that ships the ledger
		// is a required stop before it goes.
		console.log("[db] Existing SQLite install detected — using legacy init path");
		await runLegacySqliteInit(sqlite);
		return;
	}

	// ── Fresh install (or AGENTPULSE_LEGACY_INIT=false): Drizzle migrate ──────
	if (forceDrizzle && isExistingInstall) {
		console.log("[db] AGENTPULSE_LEGACY_INIT=false — forcing Drizzle migrate on existing install");
	} else {
		console.log("[db] Fresh SQLite install — using Drizzle migrate");
	}

	const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
	const migrationsFolder = resolveMigrationsPath("sqlite");
	if (isExistingInstall) {
		// Throws a MigrationLedgerError (the caller exits cleanly) rather than let migrate() replay
		// into a half-applied migration or skip one the schema lacks. Writes nothing in that case.
		const report = reconcileSqliteMigrationLedger(
			// biome-ignore lint/style/noNonNullAssertion: postgres path returned early; sqlite is non-null here
			_client.sqlite!,
			migrationsFolder,
			"forced",
		);
		console.log(describeLedgerReport(report, migrationsFolder));
	}
	migrate(_client.db as unknown as Parameters<typeof migrate>[0], { migrationsFolder });

	// For the Drizzle path, cascade rebuild and FTS bootstrap run against
	// the singleton's raw SQLite handle (_client.sqlite), NOT the test handle.
	// The test `handle` parameter is a legacy-init isolation tool only.
	// biome-ignore lint/style/noNonNullAssertion: postgres path returned early; sqlite is non-null here
	const drizzleSqlite = _client.sqlite!;

	// Cascade-FK rebuild is still needed on fresh Drizzle installs:
	// the SQLite schema files don't declare FKs on child tables (Decision 7),
	// so the rebuild adds them post-migration exactly as in the legacy path.
	rebuildSessionChildFks(drizzleSqlite);

	// FTS5 virtual tables + triggers stay in raw DDL here — drizzle-kit does
	// not generate CREATE VIRTUAL TABLE for FTS5. Bootstrapped after Drizzle
	// migrate so the underlying tables are guaranteed to exist.
	await runFtsBootstrap(drizzleSqlite);

	console.log("[db] Database initialized (fresh SQLite via Drizzle)");
}

/**
 * Legacy SQLite init path. Run when an existing install is detected
 * (sessions table already present) and AGENTPULSE_LEGACY_INIT is not "false".
 *
 * Contains the original CREATE TABLE IF NOT EXISTS blocks, the ALTER TABLE
 * migration array, the cascade-FK rebuild, HITL backfill, FTS bootstrap,
 * and FTS backfill. Idempotent — safe to call multiple times.
 *
 * Decision 13: kept alive for one release. Phase 8 (dexter L-2) removes it.
 */
async function runLegacySqliteInit(sqlite: Database): Promise<void> {
	// A DB born through Drizzle collects duplicate open watcher runs until its
	// first restart (the unique index only exists on this path). Resolve them
	// before the base DDL below creates that index, or boot would fail on it.
	const hasWatcherRuns = sqlite
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_watcher_runs'")
		.get();
	if (hasWatcherRuns) sqlite.exec(DEDUPE_OPEN_RUNS_SQL);

	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			display_name TEXT,
			agent_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			cwd TEXT,
			transcript_path TEXT,
			model TEXT,
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
			ended_at TEXT,
			semantic_status TEXT,
			current_task TEXT,
			plan_summary TEXT,
			total_tool_uses INTEGER NOT NULL DEFAULT 0,
			metadata TEXT DEFAULT '{}'
		);

		CREATE TABLE IF NOT EXISTS events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL REFERENCES sessions(session_id),
			event_type TEXT NOT NULL,
			category TEXT,
			source TEXT NOT NULL DEFAULT 'observed_hook',
			content TEXT,
			is_noise INTEGER NOT NULL DEFAULT 0,
			provider_event_type TEXT,
			tool_name TEXT,
			tool_input TEXT,
			tool_response TEXT,
			raw_payload TEXT NOT NULL,
			dedup_key TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'user',
			disabled_at TEXT,
			last_login_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			auth_source TEXT NOT NULL DEFAULT 'local',
			provider TEXT,
			subject TEXT,
			subject_source TEXT,
			display_name TEXT,
			must_change_password INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

		CREATE TABLE IF NOT EXISTS auth_sessions (
			token_hash TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			user_agent TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
			auth_source TEXT NOT NULL DEFAULT 'local',
			sso_subject TEXT,
			sso_username TEXT,
			provider TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
		CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

		CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			key_hash TEXT NOT NULL UNIQUE,
			key_prefix TEXT NOT NULL,
			is_active INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_used_at TEXT,
			scopes TEXT NOT NULL DEFAULT '["ingest"]',
			owner_user_id TEXT,
			created_by_user_id TEXT
		);

		CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS session_templates (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			description TEXT,
			agent_type TEXT NOT NULL,
			cwd TEXT NOT NULL,
			base_instructions TEXT NOT NULL DEFAULT '',
			task_prompt TEXT NOT NULL DEFAULT '',
			model TEXT,
			approval_policy TEXT,
			sandbox_mode TEXT,
			env TEXT NOT NULL DEFAULT '{}',
			tags TEXT NOT NULL DEFAULT '[]',
			is_favorite INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS supervisors (
			id TEXT PRIMARY KEY,
			host_name TEXT NOT NULL,
			platform TEXT NOT NULL,
			arch TEXT NOT NULL,
			version TEXT NOT NULL,
			capabilities_json TEXT NOT NULL DEFAULT '{}',
			trusted_roots_json TEXT NOT NULL DEFAULT '[]',
			status TEXT NOT NULL DEFAULT 'connected',
			capability_schema_version INTEGER NOT NULL DEFAULT 1,
			config_schema_version INTEGER NOT NULL DEFAULT 1,
			last_heartbeat_at TEXT NOT NULL DEFAULT (datetime('now')),
			heartbeat_lease_expires_at TEXT NOT NULL DEFAULT (datetime('now', '+90 seconds')),
			enrollment_state TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS supervisor_enrollment_tokens (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			supervisor_id TEXT,
			token_hash TEXT NOT NULL UNIQUE,
			token_prefix TEXT NOT NULL,
			is_active INTEGER NOT NULL DEFAULT 1,
			expires_at TEXT,
			used_at TEXT,
			revoked_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS supervisor_credentials (
			id TEXT PRIMARY KEY,
			supervisor_id TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			token_prefix TEXT NOT NULL,
			is_active INTEGER NOT NULL DEFAULT 1,
			last_used_at TEXT,
			revoked_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS launch_requests (
			id TEXT PRIMARY KEY,
			template_id TEXT,
			launch_correlation_id TEXT NOT NULL UNIQUE,
			agent_type TEXT NOT NULL,
			cwd TEXT NOT NULL,
			base_instructions TEXT NOT NULL DEFAULT '',
			task_prompt TEXT NOT NULL DEFAULT '',
			model TEXT,
			approval_policy TEXT,
			sandbox_mode TEXT,
			requested_launch_mode TEXT NOT NULL DEFAULT 'interactive_terminal',
			env_json TEXT NOT NULL DEFAULT '{}',
			launch_spec_json TEXT NOT NULL DEFAULT '{}',
			requested_by TEXT,
			requested_supervisor_id TEXT,
			routing_policy TEXT,
			resolved_supervisor_id TEXT,
			routing_decision_json TEXT,
			claimed_by_supervisor_id TEXT,
			claim_token TEXT,
			status TEXT NOT NULL DEFAULT 'draft',
			error TEXT,
			validation_warnings_json TEXT NOT NULL DEFAULT '[]',
			validation_summary TEXT,
			dispatch_started_at TEXT,
			dispatch_finished_at TEXT,
			awaiting_session_deadline_at TEXT,
			pid INTEGER,
			provider_launch_metadata_json TEXT,
			retry_of_launch_request_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS managed_sessions (
			session_id TEXT PRIMARY KEY,
			launch_request_id TEXT NOT NULL,
			supervisor_id TEXT NOT NULL,
			provider_session_id TEXT,
			provider_thread_id TEXT,
			managed_state TEXT NOT NULL DEFAULT 'pending',
			correlation_source TEXT,
			desired_thread_title TEXT,
			provider_thread_title TEXT,
			provider_sync_state TEXT NOT NULL DEFAULT 'pending',
			provider_sync_error TEXT,
			last_provider_sync_at TEXT,
			provider_protocol_version TEXT,
			provider_capability_snapshot_json TEXT,
			active_control_action_id TEXT,
			control_lock_expires_at TEXT,
			host_name TEXT,
			host_affinity_reason TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS control_actions (
			id TEXT PRIMARY KEY,
			session_id TEXT,
			launch_request_id TEXT,
			action_type TEXT NOT NULL,
			requested_by TEXT,
			status TEXT NOT NULL DEFAULT 'queued',
			error TEXT,
			metadata_json TEXT,
			idempotency_key TEXT,
			claimed_by_supervisor_id TEXT,
			finished_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
		CREATE INDEX IF NOT EXISTS idx_sessions_agent_type ON sessions(agent_type);
		CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity_at);
		CREATE INDEX IF NOT EXISTS idx_sessions_agent_type_last_activity ON sessions(agent_type, last_activity_at);
		CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id);
		CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
		CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
		CREATE INDEX IF NOT EXISTS idx_events_created_at_id ON events(created_at, id);
		CREATE INDEX IF NOT EXISTS idx_templates_agent_type ON session_templates(agent_type);
		CREATE INDEX IF NOT EXISTS idx_templates_updated_at ON session_templates(updated_at);
		CREATE INDEX IF NOT EXISTS idx_supervisors_status ON supervisors(status);
		CREATE INDEX IF NOT EXISTS idx_supervisors_lease ON supervisors(heartbeat_lease_expires_at);
		CREATE INDEX IF NOT EXISTS idx_supervisor_enrollment_active ON supervisor_enrollment_tokens(is_active);
		CREATE INDEX IF NOT EXISTS idx_supervisor_credentials_supervisor ON supervisor_credentials(supervisor_id);
		CREATE INDEX IF NOT EXISTS idx_launch_requests_status ON launch_requests(status);
		CREATE INDEX IF NOT EXISTS idx_launch_requests_supervisor ON launch_requests(requested_supervisor_id);
		CREATE INDEX IF NOT EXISTS idx_control_actions_session ON control_actions(session_id);
		CREATE INDEX IF NOT EXISTS idx_control_actions_status ON control_actions(status);
	`);

	// AI watcher tables are always created. The AGENTPULSE_AI_ENABLED flag
	// gates runtime service startup, not schema shape, so migrations are
	// deterministic across environments (Phase 1 of AI control-plane plan).
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS llm_providers (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL DEFAULT 'local',
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			model TEXT NOT NULL,
			base_url TEXT,
			credential_ciphertext TEXT NOT NULL,
			credential_hint TEXT NOT NULL,
			is_default INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS watcher_configs (
			session_id TEXT PRIMARY KEY,
			enabled INTEGER NOT NULL DEFAULT 0,
			provider_id TEXT NOT NULL,
			policy TEXT NOT NULL DEFAULT 'ask_always',
			channel_id TEXT,
			max_continuations INTEGER NOT NULL DEFAULT 10,
			continuations_used INTEGER NOT NULL DEFAULT 0,
			max_daily_cents INTEGER,
			system_prompt TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_watcher_configs_enabled ON watcher_configs(enabled);

		CREATE TABLE IF NOT EXISTS ai_daily_spend (
			user_id TEXT NOT NULL,
			date TEXT NOT NULL,
			spend_cents INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY (user_id, date)
		);

		CREATE TABLE IF NOT EXISTS watcher_proposals (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			provider_id TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending',
			decision TEXT,
			next_prompt TEXT,
			report_summary TEXT,
			raw_response_json TEXT,
			trigger_event_id TEXT,
			tokens_in INTEGER NOT NULL DEFAULT 0,
			tokens_out INTEGER NOT NULL DEFAULT 0,
			cost_cents INTEGER NOT NULL DEFAULT 0,
			usage_estimated INTEGER NOT NULL DEFAULT 0,
			error_sub_type TEXT,
			error_message TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_watcher_proposals_session ON watcher_proposals(session_id);
		CREATE INDEX IF NOT EXISTS idx_watcher_proposals_state ON watcher_proposals(state);

		CREATE TABLE IF NOT EXISTS ai_watcher_runs (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			trigger_event_id INTEGER,
			trigger_kind TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'queued',
			dedupe_key TEXT NOT NULL,
			lease_owner TEXT,
			lease_expires_at TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 0,
			last_error_sub_type TEXT,
			claimed_at TEXT,
			completed_at TEXT,
			proposal_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_ai_watcher_runs_status_lease
			ON ai_watcher_runs(status, lease_expires_at);
		CREATE INDEX IF NOT EXISTS idx_ai_watcher_runs_session_created
			ON ai_watcher_runs(session_id, created_at DESC);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_watcher_runs_open_per_session
			ON ai_watcher_runs(session_id)
			WHERE status IN ('queued', 'claimed', 'running');

		CREATE TABLE IF NOT EXISTS ai_inbox_snoozes (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			target_id TEXT NOT NULL,
			snoozed_until TEXT NOT NULL,
			created_by TEXT,
			reason TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_inbox_snoozes_target
			ON ai_inbox_snoozes(kind, target_id);
		CREATE INDEX IF NOT EXISTS idx_ai_inbox_snoozes_until
			ON ai_inbox_snoozes(snoozed_until);

		CREATE TABLE IF NOT EXISTS notification_channels (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL DEFAULT 'local',
			kind TEXT NOT NULL,
			label TEXT NOT NULL,
			credential_ciphertext TEXT,
			config_json TEXT,
			is_active INTEGER NOT NULL DEFAULT 1,
			verified_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS ai_hitl_requests (
			id TEXT PRIMARY KEY,
			proposal_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			channel_id TEXT,
			status TEXT NOT NULL DEFAULT 'awaiting_reply',
			reply_kind TEXT,
			reply_text TEXT,
			expires_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_ai_hitl_requests_session_status
			ON ai_hitl_requests(session_id, status);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_hitl_requests_open_per_session
			ON ai_hitl_requests(session_id)
			WHERE status = 'awaiting_reply';

		CREATE TABLE IF NOT EXISTS ask_threads (
			id TEXT PRIMARY KEY,
			title TEXT,
			origin TEXT NOT NULL DEFAULT 'web',
			telegram_chat_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			archived_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_ask_threads_updated
			ON ask_threads(updated_at DESC)
			WHERE archived_at IS NULL;
		-- The telegram_chat_id index lives in the migrations array below so
		-- it can run AFTER the ALTER TABLE that adds the column on DBs
		-- created before origin/telegram_chat_id existed.

		CREATE TABLE IF NOT EXISTS ask_messages (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			role TEXT NOT NULL,
			content TEXT NOT NULL,
			context_session_ids TEXT,
			tokens_in INTEGER,
			tokens_out INTEGER,
			error_message TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_ask_messages_thread
			ON ask_messages(thread_id, created_at);
	`);

	// Migrations: add columns that may not exist on older databases
	const migrations = [
		"ALTER TABLE sessions ADD COLUMN display_name TEXT",
		"ALTER TABLE sessions ADD COLUMN notes TEXT DEFAULT ''",
		"ALTER TABLE sessions ADD COLUMN is_working INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE sessions ADD COLUMN git_branch TEXT",
		"ALTER TABLE sessions ADD COLUMN claude_md_content TEXT",
		"ALTER TABLE sessions ADD COLUMN claude_md_path TEXT",
		"ALTER TABLE sessions ADD COLUMN claude_md_checksum TEXT",
		"ALTER TABLE sessions ADD COLUMN claude_md_updated_at TEXT",
		"ALTER TABLE events ADD COLUMN category TEXT",
		"ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'observed_hook'",
		"ALTER TABLE events ADD COLUMN content TEXT",
		"ALTER TABLE events ADD COLUMN is_noise INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE events ADD COLUMN provider_event_type TEXT",
		// AGEN-16: durable dedup identity (Decision 2). Nullable; content-window
		// rows never carry one. The indexes below reference this column, so
		// they must run after it exists on every install (fresh table DDL
		// already declares it; this ALTER is the idempotent upgrade path for
		// pre-existing installs).
		"ALTER TABLE events ADD COLUMN dedup_key TEXT",
		// Migration 0018: when a managed event happened (display only), nullable.
		"ALTER TABLE events ADD COLUMN occurred_at TEXT",
		"CREATE INDEX IF NOT EXISTS idx_events_session_id_id ON events(session_id, id)",
		"CREATE UNIQUE INDEX IF NOT EXISTS uq_events_session_dedup_key ON events(session_id, dedup_key)",
		"ALTER TABLE session_templates ADD COLUMN description TEXT",
		"ALTER TABLE session_templates ADD COLUMN base_instructions TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE session_templates ADD COLUMN task_prompt TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE session_templates ADD COLUMN model TEXT",
		"ALTER TABLE session_templates ADD COLUMN approval_policy TEXT",
		"ALTER TABLE session_templates ADD COLUMN sandbox_mode TEXT",
		"ALTER TABLE session_templates ADD COLUMN env TEXT NOT NULL DEFAULT '{}'",
		"ALTER TABLE session_templates ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'",
		"ALTER TABLE session_templates ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE session_templates ADD COLUMN created_at TEXT NOT NULL DEFAULT (datetime('now'))",
		"ALTER TABLE session_templates ADD COLUMN updated_at TEXT NOT NULL DEFAULT (datetime('now'))",
		"ALTER TABLE supervisors ADD COLUMN capability_schema_version INTEGER NOT NULL DEFAULT 1",
		"ALTER TABLE supervisors ADD COLUMN config_schema_version INTEGER NOT NULL DEFAULT 1",
		"ALTER TABLE supervisors ADD COLUMN heartbeat_lease_expires_at TEXT NOT NULL DEFAULT (datetime('now', '+90 seconds'))",
		"ALTER TABLE supervisors ADD COLUMN enrollment_state TEXT NOT NULL DEFAULT 'active'",
		"ALTER TABLE supervisors ADD COLUMN exclude_rules_state TEXT",
		"ALTER TABLE supervisors ADD COLUMN outbox_state TEXT",
		"ALTER TABLE supervisor_enrollment_tokens ADD COLUMN supervisor_id TEXT",
		"ALTER TABLE supervisors ADD COLUMN codex_rate_limits TEXT",
		"ALTER TABLE launch_requests ADD COLUMN requested_launch_mode TEXT NOT NULL DEFAULT 'interactive_terminal'",
		"ALTER TABLE launch_requests ADD COLUMN routing_policy TEXT",
		"ALTER TABLE launch_requests ADD COLUMN resolved_supervisor_id TEXT",
		"ALTER TABLE launch_requests ADD COLUMN routing_decision_json TEXT",
		"ALTER TABLE launch_requests ADD COLUMN validation_warnings_json TEXT NOT NULL DEFAULT '[]'",
		"ALTER TABLE launch_requests ADD COLUMN validation_summary TEXT",
		"ALTER TABLE launch_requests ADD COLUMN claimed_by_supervisor_id TEXT",
		"ALTER TABLE launch_requests ADD COLUMN claim_token TEXT",
		"ALTER TABLE launch_requests ADD COLUMN dispatch_started_at TEXT",
		"ALTER TABLE launch_requests ADD COLUMN dispatch_finished_at TEXT",
		"ALTER TABLE launch_requests ADD COLUMN awaiting_session_deadline_at TEXT",
		"ALTER TABLE launch_requests ADD COLUMN pid INTEGER",
		"ALTER TABLE launch_requests ADD COLUMN provider_launch_metadata_json TEXT",
		"ALTER TABLE launch_requests ADD COLUMN retry_of_launch_request_id TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN correlation_source TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN provider_thread_id TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN desired_thread_title TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN provider_thread_title TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN provider_sync_state TEXT NOT NULL DEFAULT 'pending'",
		"ALTER TABLE managed_sessions ADD COLUMN provider_sync_error TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN last_provider_sync_at TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN provider_protocol_version TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN provider_capability_snapshot_json TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN active_control_action_id TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN control_lock_expires_at TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN host_name TEXT",
		"ALTER TABLE managed_sessions ADD COLUMN host_affinity_reason TEXT",
		// AI watcher session-level columns (safe additive)
		"ALTER TABLE sessions ADD COLUMN watcher_state TEXT",
		"ALTER TABLE sessions ADD COLUMN watcher_last_run_at TEXT",
		"ALTER TABLE sessions ADD COLUMN watcher_last_user_prompt_at TEXT",
		"ALTER TABLE sessions ADD COLUMN ai_spend_cents INTEGER NOT NULL DEFAULT 0",
		// Phase 5: template provenance (ai_distillation | null for manual).
		"ALTER TABLE session_templates ADD COLUMN metadata TEXT",
		// Phase 7 channel verification.
		"ALTER TABLE notification_channels ADD COLUMN verified_at TEXT",
		// Ask-via-Telegram: origin + Telegram chat mapping.
		"ALTER TABLE ask_threads ADD COLUMN origin TEXT NOT NULL DEFAULT 'web'",
		"ALTER TABLE ask_threads ADD COLUMN telegram_chat_id TEXT",
		// Index depends on the column above — keep it in the try/catch
		// migration list so it gets created regardless of whether the
		// DB was created fresh (column present) or legacy (column added
		// by the ALTER above).
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_ask_threads_telegram_chat ON ask_threads(telegram_chat_id) WHERE telegram_chat_id IS NOT NULL AND archived_at IS NULL",
		// Phase 1: projects registry
		`CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			cwd TEXT NOT NULL,
			github_repo_url TEXT,
			default_agent_type TEXT,
			default_model TEXT,
			default_launch_mode TEXT,
			notes TEXT,
			tags TEXT,
			is_favorite INTEGER NOT NULL DEFAULT 0,
			metadata TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		"CREATE INDEX IF NOT EXISTS idx_projects_cwd ON projects(cwd)",
		"ALTER TABLE sessions ADD COLUMN project_id TEXT",
		"CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id)",
		// Phase 3: AI-initiated action requests (launch approvals etc.)
		`CREATE TABLE IF NOT EXISTS ai_action_requests (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'awaiting_reply',
			failure_reason TEXT,
			question TEXT NOT NULL,
			payload TEXT NOT NULL,
			origin TEXT NOT NULL,
			channel_id TEXT,
			ask_thread_id TEXT,
			resolved_at TEXT,
			resolved_by TEXT,
			result_event_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		"CREATE INDEX IF NOT EXISTS idx_ai_action_requests_status ON ai_action_requests(status)",
		// Phase A: template ↔ project linkage
		"ALTER TABLE session_templates ADD COLUMN project_id TEXT",
		"ALTER TABLE session_templates ADD COLUMN template_project_overrides TEXT",
		"CREATE INDEX IF NOT EXISTS idx_session_templates_project_id ON session_templates(project_id) WHERE project_id IS NOT NULL",
		// Phase B: AI-driven project creation via Ask (multi-turn drafts)
		`CREATE TABLE IF NOT EXISTS ai_pending_project_drafts (
			id TEXT PRIMARY KEY,
			ask_thread_id TEXT NOT NULL,
			channel_id TEXT,
			origin TEXT NOT NULL,
			draft_fields TEXT NOT NULL,
			next_question TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'drafting',
			action_request_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pending_project_drafts_thread
			ON ai_pending_project_drafts(ask_thread_id, status)
			WHERE status IN ('drafting', 'pending_approval')`,
		// P2: is_archived column — keeps archival orthogonal to session status.
		"ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0",
		// Slice 3: resume traceability — nullable, pipeline does not read it.
		"ALTER TABLE launch_requests ADD COLUMN parent_session_id TEXT",
		// Slice 6: project-level alert rules (FK cascade enforced by PRAGMA foreign_keys = ON).
		`CREATE TABLE IF NOT EXISTS project_alert_rules (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
			rule_type TEXT NOT NULL,
			params TEXT,
			channel_id TEXT,
			is_active INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		// Partial index: only active rules need fast lookup by project.
		"CREATE INDEX IF NOT EXISTS idx_project_alert_rules_project ON project_alert_rules(project_id) WHERE is_active = 1",
		// De-bounce table: one row per (rule, session); prevents double-fires within 5 minutes.
		`CREATE TABLE IF NOT EXISTS project_alert_rule_fires (
			id TEXT PRIMARY KEY,
			rule_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			fired_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_rule_fires_rule_session ON project_alert_rule_fires(rule_id, session_id)",
		// Slice B: per-session Q&A response cache.
		`CREATE TABLE IF NOT EXISTS ai_qa_cache (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			question_hash TEXT NOT NULL,
			response TEXT NOT NULL,
			last_event_id INTEGER NOT NULL,
			cached_at TEXT NOT NULL DEFAULT (datetime('now')),
			expires_at TEXT NOT NULL
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_qa_cache_session_question ON ai_qa_cache(session_id, question_hash)",
		// AGEN-69: latest AI summary of a session. Born with its cascade FK (the
		// SQLite schema convention is to retrofit it in rebuildSessionChildFks,
		// which this table deliberately is not in). Column order matches the
		// Drizzle schema and migration 0011; ai-session-summaries.test.ts pins it.
		`CREATE TABLE IF NOT EXISTS ai_session_summaries (
			session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			schema_version INTEGER NOT NULL DEFAULT 1,
			generated_at TEXT,
			attempt_status TEXT NOT NULL DEFAULT 'idle',
			through_event_id INTEGER,
			attempt_started_at TEXT,
			attempt_token TEXT,
			attempt_error_code TEXT,
			summary TEXT,
			provenance TEXT
		)`,
		// Migration 0018: one row per accepted managed-events delivery that carried
		// a delivery id. Born with its cascade FK (like ai_session_summaries), so it
		// is deliberately not in rebuildSessionChildFks. Same columns, index names
		// and column order as the Drizzle schema and the migration.
		`CREATE TABLE IF NOT EXISTS managed_delivery_receipts (
			id INTEGER PRIMARY KEY NOT NULL,
			session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			receipt_key TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS uq_managed_delivery_receipts_session_key ON managed_delivery_receipts(session_id, receipt_key)",
		"CREATE INDEX IF NOT EXISTS idx_managed_delivery_receipts_created_at ON managed_delivery_receipts(created_at)",
		// Migration 0022 (AGEN-123): the owner-only record of what each fork tool call ran.
		...FORK_TOOL_CALLS_DDL_SQLITE,
		// Migration 0024 (AGEN-163): where the transcript sync stands in each session's file.
		...TRANSCRIPT_CURSORS_DDL_SQLITE,
		// Migration 0025 (AGEN-164): session usage counters, additive-report receipts, the managed index.
		...SESSION_USAGE_DDL_SQLITE,
		// Migration "analysis_reports" (AGEN-165): consents, the run store and the owner-change trigger.
		...ANALYSIS_DDL_SQLITE,
		// Migration "analysis_worklog" (AGEN-166): work-log columns on the run table and the two work-log tables.
		...ANALYSIS_WORKLOG_DDL_SQLITE,
		...ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
		// Migration 0029 (UI usability campaign): which layout each identity reports, and two counters.
		...UI_LAYOUT_DDL_SQLITE,
		// Migration 0020 (AGEN-87): Codex approvals and their append-only audit. The
		// approvals table is born with its cascade FK, so it is not in
		// rebuildSessionChildFks. Same columns, index names and column order as the
		// Drizzle schema and the migration; the triggers come from codex-approvals-ddl.ts.
		`CREATE TABLE IF NOT EXISTS codex_approval_audit (
			id TEXT PRIMARY KEY NOT NULL,
			approval_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			host_name TEXT,
			actor_user_id TEXT,
			actor_key_id TEXT,
			actor_label TEXT NOT NULL,
			request_kind TEXT NOT NULL,
			revision INTEGER NOT NULL,
			presentation_hash TEXT NOT NULL,
			decision TEXT NOT NULL,
			outcome TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT NOT NULL,
			completed_at TEXT
		)`,
		"CREATE INDEX IF NOT EXISTS idx_codex_approval_audit_approval ON codex_approval_audit(approval_id)",
		"CREATE INDEX IF NOT EXISTS idx_codex_approval_audit_session_created ON codex_approval_audit(session_id, created_at)",
		`CREATE TABLE IF NOT EXISTS codex_approvals (
			id TEXT PRIMARY KEY NOT NULL,
			session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			runtime_epoch TEXT NOT NULL,
			rpc_id TEXT NOT NULL,
			request_kind TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			turn_id TEXT NOT NULL,
			item_id TEXT NOT NULL,
			provider_approval_id TEXT,
			presentation TEXT,
			reason_text TEXT,
			presentation_hash TEXT NOT NULL,
			presentation_revision INTEGER NOT NULL,
			approvable INTEGER NOT NULL,
			not_approvable_reason TEXT,
			can_cancel INTEGER NOT NULL DEFAULT false,
			status TEXT NOT NULL,
			closed_reason TEXT,
			host_outcome TEXT,
			decision TEXT,
			answered_by_user_id TEXT,
			answered_by_key_id TEXT,
			answered_at TEXT,
			first_delivered_at TEXT,
			last_issued_at TEXT,
			fenced_at TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			closed_at TEXT,
			updated_at TEXT NOT NULL
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS uq_codex_approvals_session_epoch_rpc ON codex_approvals(session_id, runtime_epoch, rpc_id)",
		"CREATE INDEX IF NOT EXISTS idx_codex_approvals_session_status ON codex_approvals(session_id, status)",
		"CREATE INDEX IF NOT EXISTS idx_codex_approvals_session_created ON codex_approvals(session_id, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_codex_approvals_status_expires ON codex_approvals(status, expires_at)",
		...CODEX_APPROVAL_TRIGGERS_SQLITE,
		// Mobile pairing: single-use codes (only the hash is stored). Same columns
		// as the Drizzle schema and migration 0013.
		`CREATE TABLE IF NOT EXISTS pairing_codes (
			id TEXT PRIMARY KEY NOT NULL,
			code_hash TEXT NOT NULL,
			user_id TEXT,
			access TEXT NOT NULL,
			device_label TEXT,
			minter_credential TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			redeemed_at TEXT,
			redeemed_key_id TEXT,
			redeemed_device_name TEXT
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS pairing_codes_code_hash_unique ON pairing_codes(code_hash)",
		"CREATE INDEX IF NOT EXISTS idx_pairing_codes_redeemed_key ON pairing_codes(redeemed_key_id)",
		// Mobile devices (migration 0014): same columns as the Drizzle schema. The
		// activities table is born with its cascade FKs, so it needs no rebuild.
		`CREATE TABLE IF NOT EXISTS mobile_devices (
			id TEXT PRIMARY KEY NOT NULL,
			user_id TEXT,
			api_key_id TEXT NOT NULL,
			paired_via_code_id TEXT,
			platform TEXT NOT NULL,
			environment TEXT NOT NULL,
			relay_device_id TEXT NOT NULL,
			send_token TEXT NOT NULL,
			kid TEXT NOT NULL,
			public_key TEXT NOT NULL,
			client_server_ref TEXT NOT NULL,
			device_name TEXT,
			app_version TEXT,
			os_version TEXT,
			prefs_json TEXT,
			last_seen_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			revoked_at TEXT,
			revoked_reason TEXT
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS mobile_devices_platform_relay_device_unique ON mobile_devices(platform, relay_device_id)",
		"CREATE INDEX IF NOT EXISTS idx_mobile_devices_api_key ON mobile_devices(api_key_id)",
		"CREATE INDEX IF NOT EXISTS idx_mobile_devices_user ON mobile_devices(user_id)",
		`CREATE TABLE IF NOT EXISTS mobile_device_activities (
			id TEXT PRIMARY KEY NOT NULL,
			device_id TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,
			session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			slot TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			ended_at TEXT
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS mobile_device_activities_device_session_unique ON mobile_device_activities(device_id, session_id)",
		"CREATE INDEX IF NOT EXISTS idx_mobile_device_activities_session ON mobile_device_activities(session_id)",
		// HITL deliveries (migration 0015): where an approved prompt went. Born with its cascade FK.
		`CREATE TABLE IF NOT EXISTS ai_hitl_deliveries (
			id TEXT PRIMARY KEY NOT NULL,
			proposal_id TEXT NOT NULL,
			hitl_id TEXT NOT NULL,
			session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			control_action_id TEXT,
			attempt INTEGER NOT NULL DEFAULT 1,
			terminal_state TEXT,
			approved_by_user_id TEXT,
			approved_by_key_id TEXT,
			prompt_hash TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS ai_hitl_deliveries_proposal_unique ON ai_hitl_deliveries(proposal_id)",
		"CREATE INDEX IF NOT EXISTS idx_ai_hitl_deliveries_session ON ai_hitl_deliveries(session_id)",

		// A code's redeemed key is provenance and never changes once set (migration 0013).
		`CREATE TRIGGER IF NOT EXISTS pairing_codes_redeemed_key_immutable
			BEFORE UPDATE OF redeemed_key_id ON pairing_codes
			WHEN OLD.redeemed_key_id IS NOT NULL AND NEW.redeemed_key_id IS NOT OLD.redeemed_key_id
			BEGIN
				SELECT RAISE(ABORT, 'pairing_codes.redeemed_key_id is immutable once set');
			END`,
		// Watcher modes (Notify and Continue). Mirrors drizzle/sqlite/0012 for
		// installs on the legacy init path; column order matches the Drizzle
		// schema, and watcher-modes-migration.test.ts pins both.
		"ALTER TABLE watcher_configs ADD COLUMN notify_enabled INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE watcher_configs ADD COLUMN continue_enabled INTEGER NOT NULL DEFAULT 1",
		"ALTER TABLE watcher_configs ADD COLUMN auto_confirmed_at TEXT",
		"ALTER TABLE watcher_configs ADD COLUMN auto_confirmed_by TEXT",
		"ALTER TABLE watcher_proposals ADD COLUMN turn_key TEXT",
		"ALTER TABLE watcher_proposals ADD COLUMN suggested_prompt TEXT",
		"ALTER TABLE watcher_proposals ADD COLUMN continue_kind TEXT",
		"ALTER TABLE ai_hitl_requests ADD COLUMN turn_key TEXT",
		"ALTER TABLE ai_hitl_requests ADD COLUMN trigger_event_id INTEGER",
		"ALTER TABLE ai_hitl_requests ADD COLUMN prompt_sha256 TEXT",
		"ALTER TABLE ai_hitl_requests ADD COLUMN approvable INTEGER",
		"ALTER TABLE ai_hitl_requests ADD COLUMN telegram_sent_at TEXT",
		"CREATE UNIQUE INDEX IF NOT EXISTS uq_watcher_proposals_session_turn ON watcher_proposals(session_id, turn_key) WHERE turn_key IS NOT NULL",
		// One Notify report per (session, turn). Born with its cascade FK.
		`CREATE TABLE IF NOT EXISTS ai_watcher_reports (
			id TEXT PRIMARY KEY NOT NULL,
			session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
			turn_key TEXT NOT NULL,
			trigger_event_id INTEGER,
			through_event_id INTEGER,
			verdict TEXT,
			why TEXT,
			evidence_ids TEXT,
			status TEXT NOT NULL DEFAULT 'claimed',
			failure_code TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 1,
			claimed_at TEXT,
			provider_id TEXT,
			tokens_in INTEGER NOT NULL DEFAULT 0,
			tokens_out INTEGER NOT NULL DEFAULT 0,
			cost_cents INTEGER NOT NULL DEFAULT 0,
			telegram_status TEXT,
			telegram_sent_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		"CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_watcher_reports_session_turn ON ai_watcher_reports(session_id, turn_key)",
		"CREATE INDEX IF NOT EXISTS idx_ai_watcher_reports_session_created ON ai_watcher_reports(session_id, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_ai_watcher_reports_telegram_sent ON ai_watcher_reports(telegram_sent_at)",
		// Append-only dispatch audit. No foreign keys, so it outlives its session.
		`CREATE TABLE IF NOT EXISTS ai_dispatch_audit (
			id TEXT PRIMARY KEY NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			completed_at TEXT,
			outcome TEXT NOT NULL DEFAULT 'pending',
			refusal_code TEXT,
			session_id TEXT NOT NULL,
			session_name TEXT,
			actor_kind TEXT NOT NULL,
			actor_user_id TEXT,
			actor_label TEXT,
			telegram_from_id TEXT,
			telegram_chat_id TEXT,
			prompt_sha256 TEXT,
			prompt_text TEXT,
			continue_kind TEXT,
			proposal_id TEXT,
			hitl_id TEXT,
			turn_key TEXT,
			provider_id TEXT,
			model TEXT,
			control_action_id TEXT,
			config_snapshot TEXT
		)`,
		"CREATE INDEX IF NOT EXISTS idx_ai_dispatch_audit_session_created ON ai_dispatch_audit(session_id, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_ai_dispatch_audit_outcome_created ON ai_dispatch_audit(outcome, created_at)",
		...AI_DISPATCH_AUDIT_TRIGGERS_SQLITE,
		// Slice D: freeform_match rule columns. Idempotent — SQLite ignores duplicate columns silently.
		"ALTER TABLE project_alert_rules ADD COLUMN daily_token_spend_cents INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE project_alert_rules ADD COLUMN daily_token_spend_date TEXT",
		"ALTER TABLE project_alert_rules ADD COLUMN last_evaluated_event_id INTEGER NOT NULL DEFAULT 0",
		// Slice 2 (AI task-initiated launches): provenance JSON copied into
		// sessions.metadata at correlation time. Keeps the launch-spec contract
		// clean while letting the executor stamp aiInitiated/askThreadId hints.
		"ALTER TABLE launch_requests ADD COLUMN metadata TEXT",
		// Slice 3 (AI task-initiated launches): operator-supplied display-name
		// override applied at correlation time when the auto-generated
		// adjective-noun is still in place.
		"ALTER TABLE launch_requests ADD COLUMN desired_display_name TEXT",
		// Slice 4 (AI task-initiated launches): pending-draft kind discriminator.
		// Default keeps existing rows on the add-project flow; new value
		// "launch_disambiguation" is used when Ask is waiting for the user to
		// pick a project for a launch-flavored message.
		"ALTER TABLE ai_pending_project_drafts ADD COLUMN kind TEXT NOT NULL DEFAULT 'add_project'",
		// Slice G: defensive backfill — any row whose status is 'archived' (written by
		// old frontend code or manual operator actions before Slice G) gets is_archived=1
		// so that isArchived becomes consistent with the historical intent. The status
		// value is left as-is ('archived') because it is still a valid union member for
		// one release. Idempotent: re-running is a no-op once is_archived=1.
		"UPDATE sessions SET is_archived = 1 WHERE status = 'archived' AND is_archived = 0",
		// Phase 1 (SSO bridge): SSO identity columns on auth_sessions.
		// Idempotent — the migration runner swallows "duplicate column name" errors
		// (isIdempotentMigrationError) so re-running on an already-migrated DB is safe.
		"ALTER TABLE auth_sessions ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'local'",
		"ALTER TABLE auth_sessions ADD COLUMN sso_subject TEXT",
		"ALTER TABLE auth_sessions ADD COLUMN sso_username TEXT",
		"ALTER TABLE auth_sessions ADD COLUMN provider TEXT",
		// A row's cookie was issued with the Secure attribute. Pre-existing rows get 0.
		"ALTER TABLE auth_sessions ADD COLUMN cookie_secure INTEGER NOT NULL DEFAULT 0",
		// AGEN-9: API key scopes. DEFAULT '["ingest"]' backfills all existing rows
		// to ingest-only, closing the supervisor-management escalation hole.
		"ALTER TABLE api_keys ADD COLUMN scopes TEXT NOT NULL DEFAULT '[\"ingest\"]'",
		// Identity columns on users, owner/creator columns on api_keys and
		// sessions, and owner/requester columns threaded through hosts,
		// launches, control actions, and AI action requests.
		// Idempotent — re-running on an already-migrated DB hits "duplicate column
		// name" (swallowed by isIdempotentMigrationError) for the ALTERs, and the
		// index statements already carry IF NOT EXISTS.
		"ALTER TABLE users ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'local'",
		"ALTER TABLE users ADD COLUMN provider TEXT",
		"ALTER TABLE users ADD COLUMN subject TEXT",
		"ALTER TABLE users ADD COLUMN subject_source TEXT",
		"ALTER TABLE users ADD COLUMN display_name TEXT",
		"ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE api_keys ADD COLUMN owner_user_id TEXT",
		"ALTER TABLE api_keys ADD COLUMN created_by_user_id TEXT",
		"ALTER TABLE sessions ADD COLUMN owner_user_id TEXT",
		"ALTER TABLE sessions ADD COLUMN ingest_key_id TEXT",
		"ALTER TABLE supervisors ADD COLUMN owner_user_id TEXT",
		"ALTER TABLE supervisor_enrollment_tokens ADD COLUMN created_by_user_id TEXT",
		"ALTER TABLE launch_requests ADD COLUMN requested_by_user_id TEXT",
		"ALTER TABLE control_actions ADD COLUMN requested_by_user_id TEXT",
		"ALTER TABLE ai_action_requests ADD COLUMN resolved_by_user_id TEXT",
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider_subject ON users(provider, subject)",
		"CREATE INDEX IF NOT EXISTS idx_sessions_owner_last_activity ON sessions(owner_user_id, last_activity_at)",
		"CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_user_id)",
		// Acknowledgement model (WAITING vs IDLE): nullable, additive. Mirrors the
		// drizzle migrations (sqlite 0007 / postgres 0008) for installs on the
		// legacy init path.
		"ALTER TABLE sessions ADD COLUMN last_agent_turn_completed_at TEXT",
		"ALTER TABLE sessions ADD COLUMN last_user_acknowledged_at TEXT",
		// The machine a relay or the Codex observer reported (display only,
		// unauthenticated). Mirrors the drizzle migrations for installs on the
		// legacy init path.
		"ALTER TABLE sessions ADD COLUMN reported_host TEXT",
		// Migration 0017: when the turn in progress began, and who asked an Ask
		// thread. Nullable and additive; a thread with no owner is admin-only in
		// team mode.
		"ALTER TABLE sessions ADD COLUMN current_turn_started_at TEXT",
		"ALTER TABLE ask_threads ADD COLUMN owner_user_id TEXT",
		"ALTER TABLE ask_threads ADD COLUMN owner_key_id TEXT",
		"CREATE INDEX IF NOT EXISTS idx_ask_threads_owner_user ON ask_threads(owner_user_id, updated_at DESC) WHERE archived_at IS NULL",
		"CREATE INDEX IF NOT EXISTS idx_ask_threads_owner_key ON ask_threads(owner_key_id, updated_at DESC) WHERE archived_at IS NULL AND owner_user_id IS NULL",
		"CREATE INDEX IF NOT EXISTS idx_launch_requests_created_at ON launch_requests(created_at)",
		// Migration 0016: a launch request's idempotency key (one launch per key).
		"ALTER TABLE launch_requests ADD COLUMN idempotency_key TEXT",
		"CREATE UNIQUE INDEX IF NOT EXISTS launch_requests_idempotency_key_unique ON launch_requests(idempotency_key)",
	];

	// The embeddings table and its scan index (migrations 0000 and 0010) are created whatever the
	// vector flag says: a Drizzle-born install already has both, and the migration ledger reconcile
	// (sqlite-migration-ledger.ts) only records 0000 and 0010 when they are present, so they must
	// exist here. Only the delete trigger and the model index stay opt-in: they cost writes, and
	// no migration creates them.
	migrations.push(
		"CREATE TABLE IF NOT EXISTS event_embeddings (event_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
		// Serves the bounded Ask scan (services/ai/embeddings/vector-scan.ts).
		// Mirrors the drizzle migration for installs on the legacy init path.
		"CREATE INDEX IF NOT EXISTS idx_event_embeddings_model_dim_event ON event_embeddings(model, dim, event_id)",
	);
	if (config.vectorSearchEnabled) {
		migrations.push(
			// FK-style cascade via trigger (we don't define a real FK on
			// events.id because the events table doesn't have ON DELETE
			// cascade configured and we don't want to retrofit one here).
			"CREATE TRIGGER IF NOT EXISTS trg_events_ad_embeddings AFTER DELETE ON events BEGIN DELETE FROM event_embeddings WHERE event_id = OLD.id; END",
			"CREATE INDEX IF NOT EXISTS idx_event_embeddings_model ON event_embeddings(model)",
		);
	}

	for (const migration of migrations) {
		// Retry on lock contention — during rolling k8s updates the old
		// pod still holds the SQLite writer briefly while the new pod
		// boots. A silently-skipped ALTER TABLE leaves the new pod with
		// a schema that doesn't match the code.
		let attempts = 0;
		while (attempts < 8) {
			try {
				sqlite.exec(migration);
				console.log(`[db] Migration applied: ${migration.slice(0, 60)}`);
				break;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const locked = /database is locked|SQLITE_BUSY/i.test(message);
				if (locked) {
					attempts += 1;
					const backoffMs = 250 * 2 ** attempts;
					console.warn(`[db] Migration locked (attempt ${attempts}); retrying in ${backoffMs}ms`);
					// Bun's sync sleep blocks the event loop — fine here
					// because initializeDatabase already runs synchronously
					// during boot before anything else starts listening.
					Bun.sleepSync(backoffMs);
					continue;
				}
				// Slice MIGR-HARDENING-1 (M-1): only swallow the *expected*
				// idempotent-replay errors that fall out of "ALTER TABLE
				// ADD COLUMN" / "CREATE TABLE" / "CREATE INDEX" running a
				// second time on a DB that already has the schema. Anything
				// else (typo, type mismatch, broken CREATE TABLE) used to
				// pass silently; now it surfaces.
				if (isIdempotentMigrationError(message)) {
					break;
				}
				throw new Error(`[db] Migration failed: ${migration.slice(0, 80)} — ${message}`, {
					cause: err instanceof Error ? err : undefined,
				});
			}
		}
		if (attempts >= 8) {
			throw new Error(
				`[db] Migration never completed after 8 attempts due to lock contention: ${migration.slice(0, 80)}`,
			);
		}
	}

	// Slice DB-1: rebuild child-table FKs so deletes on `sessions` cascade.
	// SQLite cannot ALTER TABLE … ADD CONSTRAINT, so for each child we build
	// a `__new` table with the cascading FK, copy rows over, drop the old
	// table, and rename. Self-skips when `PRAGMA foreign_key_list` already
	// shows ON DELETE CASCADE for `session_id`. Triggers and indexes are
	// captured from sqlite_master BEFORE the swap and re-applied after.
	rebuildSessionChildFks(sqlite);

	// Phase 1 AI control-plane migration: backfill ai_hitl_requests for any
	// open watcher_proposals that still carry legacy `hitl_waiting` state.
	// Idempotent — only inserts when no hitl_request row already exists.
	try {
		sqlite.exec(`
			INSERT INTO ai_hitl_requests (id, proposal_id, session_id, status, created_at, updated_at)
			SELECT
				lower(hex(randomblob(16))),
				p.id,
				p.session_id,
				'awaiting_reply',
				p.updated_at,
				p.updated_at
			FROM watcher_proposals p
			WHERE p.state = 'hitl_waiting'
			AND NOT EXISTS (
				SELECT 1 FROM ai_hitl_requests h WHERE h.proposal_id = p.id
			)
		`);
	} catch (err) {
		console.warn("[db] HITL backfill skipped:", err);
	}

	recordMigrationLedgerOnLegacyPath(sqlite);

	// FTS bootstrap + backfill shared with the Drizzle fresh-install path.
	await runFtsBootstrap(sqlite);

	console.log("[db] Database initialized");
}

/**
 * Legacy path: record the migrations the schema now has in __drizzle_migrations, so an operator can
 * later set AGENTPULSE_LEGACY_INIT=false. Never fails boot: the schema work above is what the server
 * needs, and the next boot tries again.
 */
function recordMigrationLedgerOnLegacyPath(sqlite: Database): void {
	try {
		const folder = resolveMigrationsPath("sqlite");
		const report = reconcileSqliteMigrationLedger(sqlite, folder, "legacy");
		console.log(describeLedgerReport(report, folder));
		if (report.problem) {
			console.warn(`[db] migration ledger not updated: ${report.problem.message}`);
		}
	} catch (err) {
		if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
		console.warn(
			`[db] migration ledger not updated: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Bootstrap the SQLite FTS5 virtual tables, triggers, and backfill.
 *
 * Kept in raw DDL (not in the Drizzle schema) because drizzle-kit does not
 * generate CREATE VIRTUAL TABLE for FTS5. Called by both the legacy init
 * path and the fresh Drizzle install path.
 *
 * Idempotent: CREATE VIRTUAL TABLE IF NOT EXISTS and CREATE TRIGGER IF NOT
 * EXISTS make it safe to call on an already-bootstrapped database.
 *
 * Only runs on the SQLite dialect. On Postgres, the search backend is
 * `PostgresSearchBackend` which queries source tables directly — no shadow
 * FTS tables or triggers are installed.
 */
async function runFtsBootstrap(sqlite: Database): Promise<void> {
	if (config.dialect !== "sqlite") return;

	// Decision 20 (F74): the events FTS delete trigger used to key on a plain
	// UNINDEXED `event_id` column, which is a full FTS5 table scan per
	// deleted event (9.2 ms/event measured; a 41k-row session delete took
	// 306.5 s, past the ~60 s liveness kill). Detect a pre-upgrade trigger by
	// its stored SQL text and re-key to `rowid = events.id` once.
	//
	// F130: also detect a trigger that's already rowid-keyed but predates the
	// `WHEN OLD.event_type IN (...)` guard (fts-ddl.ts), so an install that
	// already picked up the rowid fix without the guard still gets upgraded.
	let needsRowidRekey = false;
	try {
		const existingTrigger = sqlite
			.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_events_ad_fts'")
			.get() as { sql: string | null } | undefined;
		if (existingTrigger?.sql) {
			const hasRowidKey = existingTrigger.sql.includes("rowid = OLD.id");
			const hasEventTypeGuard = /WHEN\s+OLD\.event_type\s+IN/i.test(existingTrigger.sql);
			needsRowidRekey = !hasRowidKey || !hasEventTypeGuard;
		}
	} catch (err) {
		console.warn("[db] FTS rowid-upgrade check failed:", err);
	}

	// F129: the drop, the trigger recreate and the rowid re-key rebuild used
	// to be three separate exec() calls — a DROP outside any transaction,
	// then a bootstrap exec, then a second BEGIN/COMMIT for the rebuild. A
	// failure between the DROP and the rebuild (e.g. the bootstrap exec
	// throwing) left the triggers dropped with nothing to replace them:
	// search silently broke until the next boot happened to retry. All three
	// steps now run inside one transaction; on any failure we roll back,
	// which restores the pre-upgrade triggers and FTS index exactly as they
	// were, and warn. We do not fail initializeDatabase() over this — search
	// is not critical enough to block boot, and detection is by trigger
	// text, so the next boot retries automatically.
	if (needsRowidRekey) {
		try {
			console.log("[db] Re-keying SQLite FTS event index to rowid = events.id");
			sqlite.exec("BEGIN;");
			try {
				sqlite.exec("DROP TRIGGER IF EXISTS trg_events_ai_fts;");
				sqlite.exec("DROP TRIGGER IF EXISTS trg_events_ad_fts;");
				sqlite.exec(EVENTS_FTS_DDL);
				sqlite.exec("DELETE FROM search_events_fts;");
				sqlite.exec(`
					INSERT INTO search_events_fts(rowid, event_id, session_id, event_type, text, created_at)
					SELECT id, id, session_id, event_type, ${EVENT_TEXT_COALESCE_SELECT}, created_at
					FROM events
					WHERE event_type IN (${FTS_INDEXED_EVENT_TYPES_SQL_LIST});
				`);
				sqlite.exec("COMMIT;");
				console.log("[db] FTS rowid re-key complete");
			} catch (err) {
				sqlite.exec("ROLLBACK;");
				throw err;
			}
		} catch (err) {
			console.warn(
				"[db] FTS rowid re-key failed (rolled back; prior triggers/index left intact; will retry on next boot):",
				err,
			);
		}
	}

	// Search backend bootstrap. The SQLite FTS5 virtual tables + triggers
	// are shared DDL (db/fts-ddl.ts) with search/sqlite-fts-backend.ts's
	// SqliteFtsBackend.initialize() — one module, Pattern parity P-6. Runs
	// after the re-key: on fresh installs (no existing trigger to upgrade)
	// this is the only place the events triggers get created; on an
	// already-upgraded DB every statement here is a no-op (IF NOT EXISTS /
	// the trigger already carries the guard).
	try {
		sqlite.exec(FTS_BOOTSTRAP_SQL);
	} catch (err) {
		console.warn("[db] FTS5 search index bootstrap failed:", err);
	}

	// Backfill FTS from pre-existing rows the triggers never saw. The
	// triggers only fire on INSERT/UPDATE/DELETE going forward — anything
	// that existed before the triggers were installed is invisible to
	// search until we re-index it. We detect the gap by comparing row
	// counts and only pay the cost when it's real (idempotent on fresh
	// installs where both counts are 0).
	//
	// F74: the events comparison is scoped to FTS_INDEXED_EVENT_TYPES, not
	// every event. Comparing against the full events table meant this ran on
	// every boot of any DB holding a single tool event (which is never FTS
	// indexed), rebuilding the whole events FTS index each time.
	try {
		const sessionsCount =
			(sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n ?? 0;
		const ftsSessionsCount =
			(sqlite.prepare("SELECT COUNT(*) AS n FROM search_sessions_fts").get() as { n: number }).n ??
			0;
		const indexedEventsCount =
			(
				sqlite
					.prepare(
						`SELECT COUNT(*) AS n FROM events WHERE event_type IN (${FTS_INDEXED_EVENT_TYPES_SQL_LIST})`,
					)
					.get() as { n: number }
			).n ?? 0;
		const ftsEventsCount =
			(sqlite.prepare("SELECT COUNT(*) AS n FROM search_events_fts").get() as { n: number }).n ?? 0;
		const needsSessionBackfill = sessionsCount > ftsSessionsCount;
		const needsEventBackfill = indexedEventsCount > ftsEventsCount;
		if (needsSessionBackfill || needsEventBackfill) {
			console.log(
				`[db] Backfilling FTS index: sessions ${ftsSessionsCount}/${sessionsCount}, events ${ftsEventsCount}/${indexedEventsCount}`,
			);
			sqlite.exec("BEGIN;");
			try {
				if (needsSessionBackfill) {
					sqlite.exec(`
						DELETE FROM search_sessions_fts;
						INSERT INTO search_sessions_fts(session_id, display_name, cwd, current_task, notes, agent_type, status, last_activity_at)
						SELECT session_id, display_name, cwd, current_task, notes, agent_type, status, last_activity_at
						FROM sessions;
					`);
				}
				if (needsEventBackfill) {
					sqlite.exec(`
						DELETE FROM search_events_fts;
						INSERT INTO search_events_fts(rowid, event_id, session_id, event_type, text, created_at)
						SELECT
							id,
							id,
							session_id,
							event_type,
							${EVENT_TEXT_COALESCE_SELECT},
							created_at
						FROM events
						WHERE event_type IN (${FTS_INDEXED_EVENT_TYPES_SQL_LIST});
					`);
				}
				sqlite.exec("COMMIT;");
			} catch (err) {
				sqlite.exec("ROLLBACK;");
				throw err;
			}
			console.log("[db] FTS backfill complete");
		}
	} catch (err) {
		console.warn("[db] FTS backfill skipped:", err);
	}
}

/**
 * Slice DB-1 cascade-FK rebuild. For each table that should reference
 * `sessions(session_id) ON DELETE CASCADE`:
 *
 *   1. Skip if the FK is already cascading (idempotent re-run).
 *   2. Capture column list (PRAGMA table_info) and the sqlite_master rows
 *      for indexes/triggers attached to the table.
 *   3. Inside `BEGIN; … COMMIT;` (with foreign_keys=OFF for the duration),
 *      create `<table>__new` with the same columns + cascade FK, copy rows,
 *      drop the old table, rename, and re-apply captured indexes/triggers.
 *
 * The base CREATE TABLE statements above don't carry the FK on most child
 * tables (only `events` had one, and even there without cascade), so for
 * non-`events` tables we are *adding* the FK here. Existing rows that
 * reference a now-missing session would violate the new FK; we run a
 * defensive PRAGMA foreign_key_check after each rebuild and surface the
 * row count without aborting boot — operators can clean up stragglers.
 */
function rebuildSessionChildFks(sqlite: Database): void {
	for (const { table, column } of SESSION_CHILD_FK_TARGETS) {
		try {
			const exists = sqlite
				.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
				.get(table);
			if (!exists) continue;

			// Idempotency: skip if the FK already cascades on session_id.
			const fkRows = sqlite.prepare(`PRAGMA foreign_key_list('${table}')`).all() as Array<{
				table: string;
				from: string;
				to: string;
				on_delete: string;
			}>;
			const sessionFk = fkRows.find(
				(r) => r.table === "sessions" && r.from === column && r.to === "session_id",
			);
			if (sessionFk && sessionFk.on_delete === "CASCADE") {
				continue;
			}

			rebuildTableWithCascade(sqlite, table, column);
		} catch (err) {
			// Don't abort boot if a single rebuild fails — log loudly and
			// continue. Operators see the warning; the next slice ships
			// with explicit DELETE-cascade fallback in the route handler.
			console.warn(`[db] cascade FK rebuild failed for ${table}:`, err);
		}
	}
}

/**
 * PRAGMA table_info strips the outer parens from defaults like
 * `(datetime('now'))`, returning `datetime('now')` — which SQLite then
 * refuses as a column DEFAULT (function-call defaults must be parenthesized).
 * Re-add parens for anything that isn't already a literal or already
 * parenthesized.
 */
function formatDefault(raw: string): string {
	const v = raw.trim();
	if (v.length === 0) return "''";
	if (v.startsWith("(") && v.endsWith(")")) return v;
	// Quoted string literal.
	if (v.startsWith("'") && v.endsWith("'")) return v;
	// Numeric / NULL / boolean / hex.
	if (/^-?\d+(\.\d+)?$/.test(v)) return v;
	if (/^(NULL|TRUE|FALSE|CURRENT_TIME|CURRENT_DATE|CURRENT_TIMESTAMP)$/i.test(v)) return v;
	// Anything else (function call, expression) needs parens.
	return `(${v})`;
}

function rebuildTableWithCascade(sqlite: Database, table: string, column: string): void {
	type ColRow = {
		cid: number;
		name: string;
		type: string;
		notnull: number;
		dflt_value: string | null;
		pk: number;
	};
	const cols = sqlite.prepare(`PRAGMA table_info('${table}')`).all() as ColRow[];
	if (cols.length === 0) return;

	// Capture indexes and triggers attached to the table. We exclude
	// auto-generated indexes (the `sql` column is null for those — SQLite
	// re-creates them automatically when the table is rebuilt with the
	// same constraints).
	type MasterRow = { name: string; type: string; sql: string | null };
	const attached = sqlite
		.prepare(
			"SELECT name, type, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL",
		)
		.all(table) as MasterRow[];

	// Build column DDL list. We mirror PRAGMA's view of the columns, which
	// reflects accumulated ALTER TABLE additions.
	const colDdl = cols.map((c) => {
		const parts = [`"${c.name}" ${c.type || "TEXT"}`];
		if (c.notnull) parts.push("NOT NULL");
		if (c.dflt_value !== null) parts.push(`DEFAULT ${formatDefault(c.dflt_value)}`);
		// Single-column PRIMARY KEY is captured here. Multi-column PKs
		// would need PRAGMA index_list + index_info; none of our targets
		// have composite PKs.
		if (c.pk) parts.push("PRIMARY KEY");
		return parts.join(" ");
	});
	colDdl.push(`FOREIGN KEY ("${column}") REFERENCES sessions(session_id) ON DELETE CASCADE`);

	const colNames = cols.map((c) => `"${c.name}"`).join(", ");
	const newTable = `${table}__new`;

	console.log(`[db] Rebuilding ${table} with ON DELETE CASCADE on ${column}`);

	sqlite.exec("PRAGMA foreign_keys = OFF;");
	try {
		sqlite.exec("BEGIN;");
		try {
			sqlite.exec(`CREATE TABLE ${newTable} (\n  ${colDdl.join(",\n  ")}\n);`);
			sqlite.exec(`INSERT INTO ${newTable} (${colNames}) SELECT ${colNames} FROM ${table};`);
			sqlite.exec(`DROP TABLE ${table};`);
			sqlite.exec(`ALTER TABLE ${newTable} RENAME TO ${table};`);
			// Re-apply captured indexes/triggers. CREATE … IF NOT EXISTS
			// keeps this idempotent if any of them happened to be
			// auto-restored by the rename.
			for (const row of attached) {
				if (!row.sql) continue;
				try {
					sqlite.exec(`${row.sql};`);
				} catch (err) {
					// A duplicate-name error here is fine — log and continue.
					console.warn(`[db] re-create ${row.type} ${row.name} skipped:`, err);
				}
			}
			sqlite.exec("COMMIT;");
		} catch (err) {
			sqlite.exec("ROLLBACK;");
			throw err;
		}
	} finally {
		sqlite.exec("PRAGMA foreign_keys = ON;");
	}

	// Surface (but don't abort on) any orphan rows the new FK would
	// reject. Boot continues; operator cleanup can follow later.
	try {
		const violations = sqlite
			.prepare(`PRAGMA foreign_key_check('${table}')`)
			.all() as Array<unknown>;
		if (violations.length > 0) {
			console.warn(
				`[db] ${table}: ${violations.length} row(s) reference a missing session; cascade is now active so future deletes are clean.`,
			);
		}
	} catch (err) {
		console.warn(`[db] foreign_key_check on ${table} failed:`, err);
	}
}
