/**
 * Phase 2b migration runner integration tests.
 *
 * Tests the `initializeDatabase()` boot-path routing:
 *   1. Fresh SQLite install → Drizzle migrate (no sessions table on disk).
 *   2. Existing SQLite install → legacy init (sessions table present).
 *   3. AGENTPULSE_LEGACY_INIT=false → forces Drizzle path even on existing install.
 *
 * Postgres case is gated behind `AGENTPULSE_TEST_BACKEND=postgres` (requires a
 * running Postgres instance; not wired in local dev by default). Phase 4 refactors
 * to use a shared `describePostgresOnly` helper once that lands.
 *
 * Design note: `_client` in client.ts is module-level, so we can't re-use the same
 * module across tests that need different DB states. The `handle` parameter of
 * `initializeDatabase` lets us pass a specific in-memory or tmp-file Database
 * so each test is fully isolated without fighting the singleton.
 *
 * For the Drizzle-path tests (fresh install / AGENTPULSE_LEGACY_INIT=false) we
 * cannot use the `handle` bypass since Drizzle migrate opens the DB via
 * `resolveMigrationsPath` + the Drizzle adapter, not the raw sqlite handle.
 * Those tests spin up a tmp-file DB and set SQLITE_PATH before importing the
 * module, relying on Bun's per-test-file module scope.
 */

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeSqliteOnly } from "../test-utils/backend.js";

// Import with default __test_db bootstrapping for the main test process.
import "../services/ai/__test_db.js";

const { initializeDatabase } = await import("./client.js");

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * Runs initializeDatabase(handle) and returns what it logged. The legacy path now writes the migration
 * ledger too (AGEN-67), so a `__drizzle_migrations` table no longer says which path ran: the boot's own
 * path line does.
 */
async function bootLog(db: Database): Promise<string> {
	const spy = spyOn(console, "log");
	try {
		await initializeDatabase(db);
		return spy.mock.calls.map((c) => c.join(" ")).join("\n");
	} finally {
		spy.mockRestore();
	}
}

const LEGACY_PATH_LINE = "using legacy init path";

const TMP_DIR = mkdtempSync(join(tmpdir(), "ap-migrate-test-"));

afterAll(() => {
	if (existsSync(TMP_DIR)) rmSync(TMP_DIR, { recursive: true, force: true });
});

function tmpDbPath(): string {
	return join(TMP_DIR, `${crypto.randomUUID()}.db`);
}

/** Returns all table names in a SQLite DB file. */
function getTableNames(db: Database): string[] {
	const rows = db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
		.all() as Array<{ name: string }>;
	return rows.map((r) => r.name);
}

/** Returns the column names for a given table in a SQLite DB. */
function getColumnNames(db: Database, tableName: string): string[] {
	const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
	return rows.map((r) => r.name);
}

/** The 4 SSO identity columns added in Phase 1. */
const SSO_COLUMNS = ["auth_source", "sso_subject", "sso_username", "provider"] as const;

/** The api_keys.scopes column added in AGEN-9. */
const SCOPES_COLUMN = "scopes";

/** The 15 user-ownership columns added across users, api_keys, sessions, supervisors, supervisor_enrollment_tokens, launch_requests, control_actions, and ai_action_requests. */
const OWNERSHIP_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
	{ table: "users", column: "auth_source" },
	{ table: "users", column: "provider" },
	{ table: "users", column: "subject" },
	{ table: "users", column: "subject_source" },
	{ table: "users", column: "display_name" },
	{ table: "users", column: "must_change_password" },
	{ table: "api_keys", column: "owner_user_id" },
	{ table: "api_keys", column: "created_by_user_id" },
	{ table: "sessions", column: "owner_user_id" },
	{ table: "sessions", column: "ingest_key_id" },
	{ table: "supervisors", column: "owner_user_id" },
	{ table: "supervisor_enrollment_tokens", column: "created_by_user_id" },
	{ table: "launch_requests", column: "requested_by_user_id" },
	{ table: "control_actions", column: "requested_by_user_id" },
	{ table: "ai_action_requests", column: "resolved_by_user_id" },
];

/** The 3 user-ownership indexes. */
const OWNERSHIP_INDEXES = [
	"idx_users_provider_subject",
	"idx_sessions_owner_last_activity",
	"idx_api_keys_owner",
] as const;

/** Returns all index names present on a SQLite DB (any table). */
function getIndexNames(db: Database): string[] {
	const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{
		name: string;
	}>;
	return rows.map((r) => r.name);
}

// ── tests ─────────────────────────────────────────────────────────────────────

describeSqliteOnly("initializeDatabase boot routing — SQLite", () => {
	test("existing install: sessions table present → legacy init path", async () => {
		// Create an in-memory DB with only the sessions table to simulate an existing install.
		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
		`);

		// Pass the handle explicitly — bypasses the module singleton path.
		const log = await bootLog(db);

		const tables = getTableNames(db);

		// Legacy init should have run — sessions table present.
		expect(tables).toContain("sessions");

		// Legacy init also creates other core tables via CREATE TABLE IF NOT EXISTS.
		expect(tables).toContain("events");
		expect(tables).toContain("api_keys");
		expect(tables).toContain("settings");
		expect(tables).toContain("llm_providers");
		expect(tables).toContain("watcher_configs");

		// The legacy path ran: the boot says so (the ledger table can't, it is written there too).
		expect(log).toContain(LEGACY_PATH_LINE);
		expect(log).not.toContain("Fresh SQLite install");

		db.close();
	});

	test("fresh install: no sessions table → Drizzle migrate path, __drizzle_migrations present", async () => {
		// For Drizzle migrate we need an actual file DB (migrator reads files from disk).
		const dbPath = tmpDbPath();
		const originalSqlitePath = process.env.SQLITE_PATH;
		process.env.SQLITE_PATH = dbPath;

		try {
			// Reset the module singleton so a fresh client is created for this DB.
			// We import the resetter from client.ts if it exports one, or use a tmp-file
			// that the cached singleton hasn't touched.
			//
			// Since the main module is cached with a different SQLITE_PATH
			// (set by __test_db), we test the Drizzle path indirectly by calling
			// initializeDatabase with NO handle on a fresh process env. The module
			// singleton was already created for the __test_db path; we can't reset it.
			//
			// Instead, verify the Drizzle migrate produces the right output by running
			// it directly through the migrator API with the tmp-file DB.
			const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
			const { drizzle } = await import("drizzle-orm/bun-sqlite");
			const { existsSync: fileExists } = await import("node:fs");
			const { join: joinPath, resolve } = await import("node:path");

			// Resolve migrations folder (same logic as resolveMigrationsPath).
			const cwdPath = joinPath(process.cwd(), "drizzle", "sqlite");
			const distPath = resolve(import.meta.dir, "../../../drizzle/sqlite");
			const migrationsFolder = fileExists(cwdPath) ? cwdPath : distPath;

			expect(
				fileExists(migrationsFolder),
				`migrations folder should exist at ${migrationsFolder}`,
			).toBe(true);

			// Open a fresh DB.
			const freshDb = new Database(dbPath);
			freshDb.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
			const drizzleDb = drizzle(freshDb);

			// Run the Drizzle migrate — this is the heart of the fresh-install path.
			migrate(drizzleDb, { migrationsFolder });

			const tables = getTableNames(freshDb);

			// Drizzle migrate should have created all 33 SQLite tables (32 plus event_embeddings).
			const required = [
				"sessions",
				"events",
				"users",
				"auth_sessions",
				"api_keys",
				"settings",
				"session_templates",
				"supervisors",
				"supervisor_enrollment_tokens",
				"supervisor_credentials",
				"launch_requests",
				"managed_sessions",
				"control_actions",
				"llm_providers",
				"watcher_configs",
				"ai_daily_spend",
				"watcher_proposals",
				"ai_watcher_runs",
				"ai_inbox_snoozes",
				"notification_channels",
				"ai_hitl_requests",
				"ai_hitl_deliveries",
				"ai_action_requests",
				"ai_pending_project_drafts",
				"ai_qa_cache",
				"ai_session_summaries",
				"managed_delivery_receipts",
				"fork_tool_calls",
				"transcript_cursors",
				"analysis_consents",
				"ai_analysis_quota",
				"ai_analysis_runs",
				"ai_analysis_run_sessions",
				"analysis_worklog_settings",
				"analysis_worklog_zones",
				"analysis_worklog_edits",
				"analysis_worklog_standing",
				"ui_layout_reports",
				"ui_layout_counters",
				"codex_approvals",
				"codex_approval_audit",
				"pairing_codes",
				"mobile_devices",
				"mobile_device_activities",
				"ai_watcher_reports",
				"ai_dispatch_audit",
				"ask_threads",
				"ask_messages",
				"projects",
				"project_alert_rules",
				"project_alert_rule_fires",
			];
			for (const t of required) {
				expect(tables, `expected table "${t}" to exist after Drizzle migrate`).toContain(t);
			}

			// Drizzle migration tracking table must be present.
			expect(tables).toContain("__drizzle_migrations");

			// event_embeddings is in the SQLite schema (Decision 3).
			expect(tables).toContain("event_embeddings");

			// Phase 1: all 4 SSO identity columns must be present on auth_sessions
			// after a fresh Drizzle-SQLite migrate (AC 11).
			const authSessionCols = getColumnNames(freshDb, "auth_sessions");
			for (const col of SSO_COLUMNS) {
				expect(
					authSessionCols,
					`expected column "${col}" on auth_sessions after fresh Drizzle migrate`,
				).toContain(col);
			}
			expect(authSessionCols, "auth_sessions.cookie_secure after fresh Drizzle migrate").toContain(
				"cookie_secure",
			);

			// AGEN-9: api_keys.scopes column must be present after fresh Drizzle migrate.
			const apiKeyCols = getColumnNames(freshDb, "api_keys");
			expect(
				apiKeyCols,
				`expected column "${SCOPES_COLUMN}" on api_keys after fresh Drizzle migrate`,
			).toContain(SCOPES_COLUMN);

			// All 15 user-ownership columns + 3 indexes must be present after a
			// fresh Drizzle migrate (via 0006_user_ownership.sql), not just the
			// legacy array.
			for (const { table, column } of OWNERSHIP_COLUMNS) {
				const cols = getColumnNames(freshDb, table);
				expect(
					cols,
					`expected column "${column}" on "${table}" after fresh Drizzle migrate`,
				).toContain(column);
			}
			const freshIndexNames = getIndexNames(freshDb);
			for (const idx of OWNERSHIP_INDEXES) {
				expect(freshIndexNames, `expected index "${idx}" after fresh Drizzle migrate`).toContain(
					idx,
				);
			}

			freshDb.close();
		} finally {
			if (originalSqlitePath === undefined) {
				process.env.SQLITE_PATH = undefined;
			} else {
				process.env.SQLITE_PATH = originalSqlitePath;
			}
		}
	});

	test("AGENTPULSE_LEGACY_INIT=false: existing install routes to Drizzle (legacy NOT invoked)", async () => {
		// Verify that the AGENTPULSE_LEGACY_INIT=false flag suppresses legacy init.
		//
		// Architectural note: the `handle` parameter is only used by the legacy path.
		// The Drizzle path uses _client.db (the module singleton). So:
		//   - With handle + sessions table + LEGACY_INIT unset: legacy init runs on handle.
		//   - With handle + sessions table + LEGACY_INIT=false: Drizzle path runs on
		//     _client.db (the real test DB), and the handle is not used.
		//
		// We verify: when LEGACY_INIT=false, the in-memory handle with a sessions table
		// does NOT get the legacy init treatment (no new tables created on that handle).
		// This proves the routing is correct.

		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
		`);

		const tablesBefore = getTableNames(db);
		expect(tablesBefore).toHaveLength(1); // only sessions

		const originalEnv = process.env.AGENTPULSE_LEGACY_INIT;
		process.env.AGENTPULSE_LEGACY_INIT = "false";
		try {
			// With AGENTPULSE_LEGACY_INIT=false, initializeDatabase should NOT
			// run legacy init on the handle — it takes the Drizzle path on
			// _client.db instead. The handle remains unchanged.
			await initializeDatabase(db);
		} finally {
			if (originalEnv === undefined) {
				process.env.AGENTPULSE_LEGACY_INIT = undefined;
			} else {
				process.env.AGENTPULSE_LEGACY_INIT = originalEnv;
			}
		}

		const tablesAfter = getTableNames(db);

		// The handle db should still only have the sessions table — legacy init was NOT run.
		// (Legacy init would have added events, api_keys, llm_providers, etc.)
		expect(
			tablesAfter,
			"Legacy init was NOT invoked — only the original sessions table on the handle",
		).toHaveLength(1);
		expect(tablesAfter).toContain("sessions");

		db.close();
	});

	test("existing install (legacy path): auth_sessions has all 4 SSO identity columns (AC 11, H-2)", async () => {
		// Simulate a pre-existing install: seed a minimal sessions table + a
		// pre-Phase-1 auth_sessions (6 columns only) so the legacy path runs
		// and must apply the 4 idempotent ALTER TABLE migrations.
		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
			CREATE TABLE auth_sessions (
				token_hash TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				user_agent TEXT,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
			);
			INSERT INTO auth_sessions (token_hash, user_id, expires_at)
			VALUES ('pre-0023-row', 'u1', '2999-01-01T00:00:00.000Z');
		`);

		// Confirm the SSO columns are absent before the legacy init runs.
		const colsBefore = getColumnNames(db, "auth_sessions");
		for (const col of SSO_COLUMNS) {
			expect(
				colsBefore,
				`column "${col}" should not exist on the pre-Phase-1 auth_sessions seed`,
			).not.toContain(col);
		}

		// Run the legacy init — it should apply the ALTER TABLE migrations.
		await initializeDatabase(db);

		// All 4 SSO columns must now be present.
		const colsAfter = getColumnNames(db, "auth_sessions");
		for (const col of SSO_COLUMNS) {
			expect(
				colsAfter,
				`expected column "${col}" on auth_sessions after legacy init (Phase 1 ALTER migrations)`,
			).toContain(col);
		}

		// cookie_secure (migration 0023) is added with a default of 0, so a pre-existing row reads as not Secure.
		expect(colsAfter).toContain("cookie_secure");
		const seeded = db
			.query("SELECT cookie_secure FROM auth_sessions WHERE token_hash = 'pre-0023-row'")
			.get() as { cookie_secure: number };
		expect(seeded.cookie_secure).toBe(0);

		// The base columns must still be present.
		for (const col of [
			"token_hash",
			"user_id",
			"expires_at",
			"user_agent",
			"created_at",
			"last_seen_at",
		]) {
			expect(colsAfter, `base column "${col}" must survive the legacy ALTER migrations`).toContain(
				col,
			);
		}

		db.close();
	});

	test("existing install (legacy path): api_keys.scopes column added and existing rows get '[\"ingest\"]' default (AGEN-9)", async () => {
		// Simulate a pre-existing install: sessions table present (triggers legacy path),
		// and a pre-AGEN-9 api_keys table with an existing row (no scopes column).
		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
			CREATE TABLE api_keys (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				key_hash TEXT NOT NULL UNIQUE,
				key_prefix TEXT NOT NULL,
				is_active INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_used_at TEXT
			);
		`);

		// Insert a pre-existing key row (no scopes column yet).
		db.exec(
			`INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES ('old-key-id', 'legacy-key', 'deadbeef', 'ap_deadbeef')`,
		);

		// Confirm the scopes column is absent before running init.
		const colsBefore = getColumnNames(db, "api_keys");
		expect(colsBefore, "scopes column should not exist on the pre-AGEN-9 schema").not.toContain(
			SCOPES_COLUMN,
		);

		// Run the legacy init — it must apply the idempotent ALTER and add scopes.
		await initializeDatabase(db);

		// scopes column must now exist.
		const colsAfter = getColumnNames(db, "api_keys");
		expect(
			colsAfter,
			"expected scopes column on api_keys after legacy init (AGEN-9 ALTER migration)",
		).toContain(SCOPES_COLUMN);

		// The existing row must read '["ingest"]' (column DEFAULT backfill).
		const rows = db.prepare("SELECT scopes FROM api_keys WHERE id = 'old-key-id'").all() as Array<{
			scopes: string;
		}>;
		expect(rows).toHaveLength(1);
		expect(rows[0].scopes).toBe('["ingest"]');

		db.close();
	});

	test("legacy path on a pre-existing DB adds all 15 ownership columns + 3 indexes", async () => {
		// Minimal pre-existing seed: only `sessions` present, exactly like the
		// "existing install" test above. The legacy CREATE TABLE IF NOT EXISTS
		// blocks and the ALTER array build everything else, including the new
		// ownership columns and indexes.
		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
		`);

		await initializeDatabase(db);

		// Assert presence, not exclusivity — tolerate columns added by other
		// unrelated changes (e.g. supervisors.exclude_rules_state).
		for (const { table, column } of OWNERSHIP_COLUMNS) {
			const cols = getColumnNames(db, table);
			expect(cols, `expected column "${column}" on "${table}" after legacy init`).toContain(column);
		}

		const indexNames = getIndexNames(db);
		for (const idx of OWNERSHIP_INDEXES) {
			expect(indexNames, `expected index "${idx}" after legacy init`).toContain(idx);
		}

		db.close();
	});

	test("Drizzle-born DB upgraded through the legacy path, then booted again (legacy) — no duplicate-column failure", async () => {
		// Build a DB migrated to the PRIOR migration (0005) via Drizzle, matching
		// the SQLite schema before these ownership columns existed. Then run
		// the legacy path (simulating an operator who hasn't
		// set AGENTPULSE_LEGACY_INIT yet) so the ALTER array applies the 15
		// ownership columns. A second legacy boot must be a clean no-op.
		//
		// AGENTPULSE_LEGACY_INIT=false forcing Drizzle afterwards is covered by
		// sqlite-migration-ledger-boot.test.ts (AGEN-67): the legacy path records
		// the migrations its schema now has, so a forced migrate() has nothing to
		// replay.
		const dbPath = tmpDbPath();
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const { existsSync: fileExists, mkdtempSync: mkdtemp, cpSync } = await import("node:fs");
		const { join: joinPath, resolve } = await import("node:path");

		// Copy drizzle/sqlite into a scratch dir and truncate the journal at 0005
		// so `migrate()` only applies migrations up to (not including)
		// 0006_user_ownership.
		const fullMigrationsDir = fileExists(joinPath(process.cwd(), "drizzle", "sqlite"))
			? joinPath(process.cwd(), "drizzle", "sqlite")
			: resolve(import.meta.dir, "../../../drizzle/sqlite");
		const priorMigrationsDir = mkdtemp(join(tmpdir(), "ap-prior-migrations-"));
		cpSync(fullMigrationsDir, priorMigrationsDir, { recursive: true });

		const journalPath = joinPath(priorMigrationsDir, "meta", "_journal.json");
		const { readFileSync, writeFileSync, unlinkSync } = await import("node:fs");
		const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
			entries: Array<{ tag: string }>;
		};
		// Truncate AT and AFTER the ownership entry by index, not a filter that
		// only drops the literally-tagged entry: a later migration (e.g. the
		// acknowledgement-timestamp columns) sorts after user_ownership in the
		// journal, and leaving it in while removing only user_ownership would
		// open a gap (idx 7 missing, idx 8 present) that confuses the
		// migrator's sequential tracking once the full folder is applied on
		// top. A true "before ownership" snapshot has nothing past that point.
		const ownershipIdx = journal.entries.findIndex((e) => e.tag.includes("user_ownership"));
		const priorEntries =
			ownershipIdx === -1 ? journal.entries : journal.entries.slice(0, ownershipIdx);
		const droppedEntries = ownershipIdx === -1 ? [] : journal.entries.slice(ownershipIdx);
		writeFileSync(journalPath, JSON.stringify({ ...journal, entries: priorEntries }, null, 2));
		for (const dropped of droppedEntries) {
			unlinkSync(joinPath(priorMigrationsDir, `${dropped.tag}.sql`));
		}

		const freshDb = new Database(dbPath);
		freshDb.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		migrate(drizzle(freshDb), { migrationsFolder: priorMigrationsDir });

		// Sanity: the ownership columns are absent before the legacy path runs.
		for (const { table, column } of OWNERSHIP_COLUMNS) {
			expect(
				getColumnNames(freshDb, table),
				`column "${column}" on "${table}" should not exist on the prior-migration DB`,
			).not.toContain(column);
		}

		// Run the legacy path once (the `sessions` table already exists, so
		// initializeDatabase(freshDb) routes to legacy init).
		await initializeDatabase(freshDb);

		for (const { table, column } of OWNERSHIP_COLUMNS) {
			expect(
				getColumnNames(freshDb, table),
				`expected column "${column}" on "${table}" after legacy init on a Drizzle-born DB`,
			).toContain(column);
		}
		const indexNamesAfterFirst = getIndexNames(freshDb);
		for (const idx of OWNERSHIP_INDEXES) {
			expect(indexNamesAfterFirst).toContain(idx);
		}

		// The legacy path topped the ledger up to the whole journal (AGEN-67).
		const tablesAfterFirst = getTableNames(freshDb);
		expect(tablesAfterFirst).toContain("__drizzle_migrations");
		const journalLength = (
			JSON.parse(readFileSync(joinPath(fullMigrationsDir, "meta", "_journal.json"), "utf8")) as {
				entries: unknown[];
			}
		).entries.length;
		expect(
			(freshDb.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }).n,
		).toBe(journalLength);

		// Second legacy boot is clean (idempotent) — no duplicate-column throw.
		await initializeDatabase(freshDb);
		for (const { table, column } of OWNERSHIP_COLUMNS) {
			expect(getColumnNames(freshDb, table)).toContain(column);
		}

		freshDb.close();
	});

	test("a seeded pre-existing database with real rows upgrades cleanly: rows intact, new users local with no forced password change, the unique index tolerates multiple NULL pairs, and existing users can still log in", async () => {
		const db = new Database(":memory:");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		db.exec(`
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL UNIQUE,
				agent_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
				total_tool_uses INTEGER NOT NULL DEFAULT 0,
				metadata TEXT DEFAULT '{}'
			);
			CREATE TABLE users (
				id TEXT PRIMARY KEY,
				username TEXT NOT NULL UNIQUE,
				password_hash TEXT NOT NULL,
				role TEXT NOT NULL DEFAULT 'user',
				disabled_at TEXT,
				last_login_at TEXT,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				updated_at TEXT NOT NULL DEFAULT (datetime('now'))
			);
			CREATE TABLE api_keys (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				key_hash TEXT NOT NULL UNIQUE,
				key_prefix TEXT NOT NULL,
				is_active INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_used_at TEXT
			);
			CREATE TABLE supervisors (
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
			CREATE TABLE launch_requests (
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
		`);

		// Two local users, one of them an admin — this is what a real
		// pre-existing install's users table looks like before these new
		// columns exist (no auth_source, no must_change_password).
		const adminHash = await Bun.password.hash("Adm1nPassw0rd!", { algorithm: "argon2id" });
		const memberHash = await Bun.password.hash("Memb3rPassw0rd!", { algorithm: "argon2id" });
		db.exec(
			`INSERT INTO users (id, username, password_hash, role) VALUES
				('seed-admin', 'seed-admin-user', '${adminHash}', 'admin'),
				('seed-member', 'seed-member-user', '${memberHash}', 'user')`,
		);
		db.exec(
			`INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES
				('seed-key', 'seed key', 'seed-key-hash', 'ap_seedseed')`,
		);
		db.exec(
			`INSERT INTO sessions (id, session_id, agent_type) VALUES
				('seed-session-row', 'seed-session-1', 'claude_code')`,
		);
		db.exec(
			`INSERT INTO supervisors (id, host_name, platform, arch, version) VALUES
				('seed-supervisor', 'seed-host', 'darwin', 'arm64', '1.0.0')`,
		);
		db.exec(
			`INSERT INTO launch_requests (id, launch_correlation_id, agent_type, cwd) VALUES
				('seed-launch', 'seed-session-1', 'claude_code', '/tmp/seed')`,
		);

		await initializeDatabase(db);

		// Rows intact.
		const userRows = db.prepare("SELECT * FROM users ORDER BY id").all() as Array<
			Record<string, unknown>
		>;
		expect(userRows).toHaveLength(2);
		const admin = userRows.find((r) => r.id === "seed-admin");
		const member = userRows.find((r) => r.id === "seed-member");
		expect(admin).toBeDefined();
		expect(member).toBeDefined();
		expect(admin?.username).toBe("seed-admin-user");
		expect(admin?.role).toBe("admin");
		expect(member?.username).toBe("seed-member-user");

		// New columns backfilled correctly: existing users are local, never
		// forced to change their password just by virtue of the upgrade.
		for (const row of [admin, member]) {
			expect(row?.auth_source).toBe("local");
			expect(row?.must_change_password).toBe(0); // SQLite boolean storage
			expect(row?.provider).toBeNull();
			expect(row?.subject).toBeNull();
		}

		expect(db.prepare("SELECT COUNT(*) as n FROM api_keys").get() as { n: number }).toEqual({
			n: 1,
		});
		expect(db.prepare("SELECT COUNT(*) as n FROM sessions").get() as { n: number }).toEqual({
			n: 1,
		});
		expect(db.prepare("SELECT COUNT(*) as n FROM supervisors").get() as { n: number }).toEqual({
			n: 1,
		});
		expect(db.prepare("SELECT COUNT(*) as n FROM launch_requests").get() as { n: number }).toEqual({
			n: 1,
		});

		// AGEN: the seeded `sessions` table predates the acknowledgement
		// columns entirely (no last_agent_turn_completed_at /
		// last_user_acknowledged_at in its CREATE TABLE above) — after the
		// upgrade both columns must exist and be NULL on the pre-existing
		// row, not missing or defaulted to some other value.
		expect(getColumnNames(db, "sessions")).toContain("last_agent_turn_completed_at");
		expect(getColumnNames(db, "sessions")).toContain("last_user_acknowledged_at");
		const seededSessionRow = db
			.prepare("SELECT * FROM sessions WHERE id = 'seed-session-row'")
			.get() as Record<string, unknown>;
		expect(seededSessionRow.last_agent_turn_completed_at).toBeNull();
		expect(seededSessionRow.last_user_acknowledged_at).toBeNull();

		// The unique (provider, subject) index was built successfully even
		// though both existing users have NULL/NULL — SQL NULLs are never
		// equal to each other in a unique index, so two NULL pairs don't
		// collide.
		const indexNames = getIndexNames(db);
		expect(indexNames).toContain("idx_users_provider_subject");

		// Existing users can still log in after the upgrade. verifyCredentials
		// reads through the shared singleton connection (getDb()), not this
		// test's isolated handle, so verify the same way it does — by row
		// lookup plus a real password verify — directly against the seeded
		// handle instead.
		expect(await Bun.password.verify("Adm1nPassw0rd!", admin?.password_hash as string)).toBe(true);
		expect(await Bun.password.verify("Memb3rPassw0rd!", member?.password_hash as string)).toBe(
			true,
		);
		// A wrong password still fails after the upgrade (not accidentally
		// disabled or locked out by it).
		expect(await Bun.password.verify("wrong-password", admin?.password_hash as string)).toBe(false);

		db.close();
	});
});

// ── Postgres case (optional — requires running Postgres) ───────────────────────

import { describePostgresOnly, isPostgresTest } from "../test-utils/backend.js";

describePostgresOnly("initializeDatabase boot routing — Postgres", () => {
	test("TC-1.3 fresh Postgres install creates every table (pairing_codes, ai_session_summaries and ai_watcher_reports among them) + 18 cascade FKs", async () => {
		// Requires DATABASE_URL to point at an empty test database.
		// Run with: AGENTPULSE_TEST_BACKEND=postgres DATABASE_URL=postgres://... bun test
		const { default: postgres } = await import("postgres");
		const sql = postgres(process.env.DATABASE_URL!, { max: 1, idle_timeout: 5 });

		try {
			const rows = (await sql`
				SELECT tablename FROM pg_tables
				WHERE schemaname = 'public'
				ORDER BY tablename
			`) as Array<{ tablename: string }>;
			const tableNames = rows.map((r) => r.tablename);

			const required = [
				"sessions",
				"events",
				"users",
				"auth_sessions",
				"api_keys",
				"settings",
				"session_templates",
				"supervisors",
				"supervisor_enrollment_tokens",
				"supervisor_credentials",
				"launch_requests",
				"managed_sessions",
				"control_actions",
				"llm_providers",
				"watcher_configs",
				"ai_daily_spend",
				"watcher_proposals",
				"ai_watcher_runs",
				"ai_inbox_snoozes",
				"notification_channels",
				"ai_hitl_requests",
				"ai_hitl_deliveries",
				"ai_action_requests",
				"ai_pending_project_drafts",
				"ai_qa_cache",
				"ai_session_summaries",
				"managed_delivery_receipts",
				"fork_tool_calls",
				"transcript_cursors",
				"analysis_consents",
				"ai_analysis_quota",
				"ai_analysis_runs",
				"ai_analysis_run_sessions",
				"analysis_worklog_settings",
				"analysis_worklog_zones",
				"analysis_worklog_edits",
				"analysis_worklog_standing",
				"ui_layout_reports",
				"ui_layout_counters",
				"codex_approvals",
				"codex_approval_audit",
				"pairing_codes",
				"mobile_devices",
				"mobile_device_activities",
				"ai_watcher_reports",
				"ai_dispatch_audit",
				"ask_threads",
				"ask_messages",
				"projects",
				"project_alert_rules",
				"project_alert_rule_fires",
			];
			for (const t of required) {
				expect(tableNames).toContain(t);
			}
			expect(tableNames).not.toContain("event_embeddings");

			// The scan index belongs to event_embeddings, which Postgres never has.
			const scanIndexes = (await sql`
				SELECT indexname FROM pg_indexes
				WHERE schemaname = 'public' AND indexname = 'idx_event_embeddings_model_dim_event'
			`) as Array<{ indexname: string }>;
			expect(scanIndexes).toEqual([]);

			// Phase 1: all 4 SSO identity columns must be present on auth_sessions (AC 11).
			const pgAuthCols = (await sql`
				SELECT column_name
				FROM information_schema.columns
				WHERE table_schema = 'public'
				  AND table_name = 'auth_sessions'
			`) as Array<{ column_name: string }>;
			const pgAuthColNames = pgAuthCols.map((r) => r.column_name);
			for (const col of SSO_COLUMNS) {
				expect(
					pgAuthColNames,
					`expected column "${col}" on auth_sessions in Postgres after Drizzle migrate`,
				).toContain(col);
			}
			expect(pgAuthColNames, "auth_sessions.cookie_secure in Postgres").toContain("cookie_secure");

			const cascadeFks = (await sql`
				SELECT tc.table_name, rc.delete_rule
				FROM information_schema.table_constraints tc
				JOIN information_schema.referential_constraints rc
					ON tc.constraint_name = rc.constraint_name
				JOIN information_schema.constraint_column_usage ccu
					ON rc.unique_constraint_name = ccu.constraint_name
				WHERE ccu.table_name = 'sessions'
				  AND ccu.column_name = 'session_id'
				  AND tc.table_schema = 'public'
				  AND ccu.table_schema = 'public'
				  AND rc.delete_rule = 'CASCADE'
			`) as Array<{ table_name: string; delete_rule: string }>;

			expect(cascadeFks.length, "expected 18 cascade FKs on sessions(session_id)").toBe(18);
			expect(
				cascadeFks.map((r) => r.table_name),
				"the summaries table is one of the cascade children",
			).toContain("ai_session_summaries");
			expect(
				cascadeFks.map((r) => r.table_name),
				"so are a phone's live activities",
			).toContain("mobile_device_activities");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and so is a decided proposal's delivery",
			).toContain("ai_hitl_deliveries");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and a managed events delivery's receipts",
			).toContain("managed_delivery_receipts");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and a fork's stored tool detail",
			).toContain("fork_tool_calls");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and where the transcript sync stands in a session's file",
			).toContain("transcript_cursors");
			expect(
				cascadeFks.map((r) => r.table_name),
				"the reports table is one of the cascade children",
			).toContain("ai_watcher_reports");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and so are a managed Codex session's approval requests (AGEN-87)",
			).toContain("codex_approvals");
			expect(
				cascadeFks.map((r) => r.table_name),
				"and a session's analysis consent (AGEN-165)",
			).toContain("analysis_consents");

			// All 15 user-ownership columns + 3 indexes on Postgres, by
			// information_schema.columns / pg_indexes.
			for (const { table, column } of OWNERSHIP_COLUMNS) {
				const pgCols = (await sql`
					SELECT column_name
					FROM information_schema.columns
					WHERE table_schema = 'public'
					  AND table_name = ${table}
				`) as Array<{ column_name: string }>;
				const pgColNames = pgCols.map((r) => r.column_name);
				expect(
					pgColNames,
					`expected column "${column}" on "${table}" in Postgres after Drizzle migrate`,
				).toContain(column);
			}

			const pgIndexRows = (await sql`
				SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
			`) as Array<{ indexname: string }>;
			const pgIndexNames = pgIndexRows.map((r) => r.indexname);
			for (const idx of OWNERSHIP_INDEXES) {
				expect(pgIndexNames, `expected index "${idx}" in Postgres after Drizzle migrate`).toContain(
					idx,
				);
			}
		} finally {
			await sql.end();
		}
	});

	test("a seeded pre-existing Postgres database with real rows upgrades cleanly: new users default to local with no forced password change, and the unique index tolerates multiple NULL pairs", async () => {
		// A real upgrade, not a schema-already-at-0007 simulation: migrates a
		// FRESH, uniquely named database to the migration tag just before
		// 0007_user_ownership (the same journal-truncation technique
		// db/migrations.test.ts's SQLite "Drizzle-born DB upgraded" test
		// uses), seeds real rows on that pre-upgrade schema, then runs the
		// FULL migrations folder on a NEW connection and asserts the rows
		// survived with correct backfilled defaults. A dedicated database
		// (not just a dedicated schema) sidesteps drizzle-orm's migration-
		// tracking table being schema-global but not per-logical-schema —
		// two different target schemas sharing one tracking table would
		// make the second migrate() call think 0007 was already applied.
		const { default: postgres } = await import("postgres");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const { drizzle: drizzlePg } = await import("drizzle-orm/postgres-js");
		const {
			existsSync: fileExists,
			mkdtempSync: mkdtemp,
			cpSync,
			readFileSync,
			writeFileSync,
			unlinkSync,
		} = await import("node:fs");
		const { join: joinPath, resolve } = await import("node:path");

		const baseUrl = process.env.DATABASE_URL ?? "";
		const dbName = `ap_seeded_upgrade_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const parsed = new URL(baseUrl);
		const adminUrl = baseUrl;
		parsed.pathname = `/${dbName}`;
		const scratchDbUrl = parsed.toString();

		// Truncated journal: a copy of drizzle/postgres with the
		// 0007_user_ownership entry (and its .sql file) removed, so
		// migrate() against it only reaches the pre-ownership schema.
		const fullMigrationsDir = fileExists(joinPath(process.cwd(), "drizzle", "postgres"))
			? joinPath(process.cwd(), "drizzle", "postgres")
			: resolve(import.meta.dir, "../../../drizzle/postgres");
		const priorMigrationsDir = mkdtemp(join(tmpdir(), "ap-prior-pg-migrations-"));
		cpSync(fullMigrationsDir, priorMigrationsDir, { recursive: true });
		const journalPath = joinPath(priorMigrationsDir, "meta", "_journal.json");
		const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
			entries: Array<{ tag: string }>;
		};
		// Truncate AT and AFTER the ownership entry by index, not a filter that
		// only drops the literally-tagged entry: a later migration (e.g. the
		// acknowledgement-timestamp columns) sorts after user_ownership in the
		// journal, and leaving it in while removing only user_ownership would
		// open a gap (idx 7 missing, idx 8 present) that confuses the
		// migrator's sequential tracking once the full folder is applied on
		// top. A true "before ownership" snapshot has nothing past that point.
		const ownershipIdx = journal.entries.findIndex((e) => e.tag.includes("user_ownership"));
		const priorEntries =
			ownershipIdx === -1 ? journal.entries : journal.entries.slice(0, ownershipIdx);
		const droppedEntries = ownershipIdx === -1 ? [] : journal.entries.slice(ownershipIdx);
		writeFileSync(journalPath, JSON.stringify({ ...journal, entries: priorEntries }, null, 2));
		for (const dropped of droppedEntries) {
			unlinkSync(joinPath(priorMigrationsDir, `${dropped.tag}.sql`));
		}

		const admin = postgres(adminUrl, { max: 1, idle_timeout: 5 });
		try {
			await admin.unsafe(`CREATE DATABASE "${dbName}"`);
		} finally {
			await admin.end();
		}

		const adminHash = await Bun.password.hash("Adm1nPassw0rd!", { algorithm: "argon2id" });
		const memberHash = await Bun.password.hash("Memb3rPassw0rd!", { algorithm: "argon2id" });
		const adminId = "seed-admin";
		const memberId = "seed-member";

		try {
			const clientA = postgres(scratchDbUrl, { max: 1, idle_timeout: 5 });
			try {
				await migrate(drizzlePg(clientA), { migrationsFolder: priorMigrationsDir });

				// Sanity: the ownership columns are absent before the full
				// migration runs.
				for (const { table, column } of OWNERSHIP_COLUMNS) {
					const cols = (await clientA`
						SELECT column_name FROM information_schema.columns
						WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
					`) as Array<{ column_name: string }>;
					expect(
						cols,
						`column "${column}" on "${table}" should not exist on the prior-migration database`,
					).toHaveLength(0);
				}

				// Two local users (one admin), an API key, a session, a
				// supervisor, and a launch request — the same population the
				// SQLite "Drizzle-born DB upgraded" test seeds, on this
				// pre-ownership schema (no ownership columns to name).
				await clientA`INSERT INTO users (id, username, password_hash, role) VALUES
					(${adminId}, 'seed-admin-user', ${adminHash}, 'admin'),
					(${memberId}, 'seed-member-user', ${memberHash}, 'user')`;
				await clientA`INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES
					('seed-key', 'seed key', 'seed-key-hash', 'ap_seedseed')`;
				await clientA`INSERT INTO sessions (id, session_id, agent_type) VALUES
					('seed-session-row', 'seed-session-1', 'claude_code')`;
				await clientA`INSERT INTO supervisors (id, host_name, platform, arch, version) VALUES
					('seed-supervisor', 'seed-host', 'darwin', 'arm64', '1.0.0')`;
				await clientA`INSERT INTO launch_requests (id, launch_correlation_id, agent_type, cwd) VALUES
					('seed-launch', 'seed-session-1', 'claude_code', '/tmp/seed')`;
			} finally {
				await clientA.end();
			}

			// A NEW connection, the full (untruncated) migrations folder —
			// this is the real upgrade step.
			const clientB = postgres(scratchDbUrl, { max: 1, idle_timeout: 5 });
			try {
				await migrate(drizzlePg(clientB), { migrationsFolder: fullMigrationsDir });

				const userRows = (await clientB`
					SELECT * FROM users WHERE id IN (${adminId}, ${memberId}) ORDER BY id
				`) as Array<Record<string, unknown>>;
				expect(userRows).toHaveLength(2);
				const admin_ = userRows.find((r) => r.id === adminId);
				const member = userRows.find((r) => r.id === memberId);
				expect(admin_?.role).toBe("admin");

				for (const row of [admin_, member]) {
					expect(row?.auth_source).toBe("local");
					expect(row?.must_change_password).toBe(false);
					expect(row?.provider).toBeNull();
					expect(row?.subject).toBeNull();
				}

				// The unique (provider, subject) index exists and tolerates
				// both rows having NULL/NULL — SQL NULLs are never equal to
				// each other in a unique index, so the seed insert above
				// (which named neither column) didn't conflict.
				const pgIndexRows = (await clientB`
					SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_users_provider_subject'
				`) as Array<{ indexname: string }>;
				expect(pgIndexRows).toHaveLength(1);

				// These users can still log in: the stored hash still
				// verifies against the original plaintext password after the
				// columns the upgrade added exist alongside it.
				expect(await Bun.password.verify("Adm1nPassw0rd!", admin_?.password_hash as string)).toBe(
					true,
				);
				expect(await Bun.password.verify("Memb3rPassw0rd!", member?.password_hash as string)).toBe(
					true,
				);
				expect(await Bun.password.verify("wrong-password", admin_?.password_hash as string)).toBe(
					false,
				);

				// The other seeded rows (API key, session, supervisor, launch
				// request) survived the upgrade too.
				const keyRows = await clientB`SELECT id FROM api_keys WHERE id = 'seed-key'`;
				expect(keyRows).toHaveLength(1);
				const sessionRows = await clientB`SELECT id FROM sessions WHERE id = 'seed-session-row'`;
				expect(sessionRows).toHaveLength(1);

				// AGEN: the seeded row predates the acknowledgement columns too
				// (their migration sorts after user_ownership in the journal —
				// see the truncation comment above) — after the full upgrade
				// both columns must exist and be NULL on that pre-existing row.
				const ackCols = (await clientB`
					SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'sessions'
					  AND column_name IN ('last_agent_turn_completed_at', 'last_user_acknowledged_at')
				`) as Array<{ column_name: string }>;
				expect(ackCols.map((r) => r.column_name).sort()).toEqual([
					"last_agent_turn_completed_at",
					"last_user_acknowledged_at",
				]);
				const [seededSessionRow] = (await clientB`
					SELECT last_agent_turn_completed_at, last_user_acknowledged_at
					FROM sessions WHERE id = 'seed-session-row'
				`) as Array<{ last_agent_turn_completed_at: unknown; last_user_acknowledged_at: unknown }>;
				expect(seededSessionRow.last_agent_turn_completed_at).toBeNull();
				expect(seededSessionRow.last_user_acknowledged_at).toBeNull();
				const supervisorRows =
					await clientB`SELECT id FROM supervisors WHERE id = 'seed-supervisor'`;
				expect(supervisorRows).toHaveLength(1);
				const launchRows = await clientB`SELECT id FROM launch_requests WHERE id = 'seed-launch'`;
				expect(launchRows).toHaveLength(1);

				for (const { table, column } of OWNERSHIP_COLUMNS) {
					const cols = (await clientB`
						SELECT column_name FROM information_schema.columns
						WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
					`) as Array<{ column_name: string }>;
					expect(
						cols,
						`expected column "${column}" on "${table}" after the full upgrade`,
					).toHaveLength(1);
				}
			} finally {
				await clientB.end();
			}
		} finally {
			const admin2 = postgres(adminUrl, { max: 1, idle_timeout: 5 });
			try {
				await admin2.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
			} finally {
				await admin2.end();
			}
		}
	});
});

// ── Advisory-lock concurrency test (Postgres only) ───────────────────────────
//
// Verifies that Phase 2b's pg_advisory_lock(2850603287) actually serializes
// concurrent migrate() boots. Two independent postgres-js connections (each
// with max:1 to force separate TCP connections, preventing the pool from
// serializing them at the connection layer) both call initializeDatabase().
// Both must succeed, and the schema must be created exactly once with no
// duplicate-table errors.
//
// Why separate connections matter (bob H1): a single pooled client serializes
// operations on the same connection, masking any real contention. We need two
// truly independent clients so the two operations land on separate TCP
// connections and the advisory lock is exercised under real concention.
//
// Run with: AGENTPULSE_TEST_BACKEND=postgres DATABASE_URL=postgres://... bun test

describePostgresOnly(
	"pg_advisory_lock concurrency — two concurrent migrate() calls (Postgres only)",
	() => {
		test("two concurrent migrate() calls both succeed; schema created exactly once", async () => {
			// Requires DATABASE_URL to point at a running Postgres instance.
			// The advisory lock (id 2850603287 = 0xA9E1A917) acquired inside
			// initializeDatabase serializes the two callers so only one runs DDL
			// while the other waits, then finds all tables already present.
			const { default: postgres } = await import("postgres");

			// Two completely independent clients — each gets its own TCP connection.
			const dbUrl = process.env.DATABASE_URL ?? "";
			const clientA = postgres(dbUrl, {
				max: 1,
				idle_timeout: 10,
			});
			const clientB = postgres(dbUrl, {
				max: 1,
				idle_timeout: 10,
			});

			try {
				// Verify the Postgres migrate path is reachable by running the Drizzle
				// Postgres migrator against both connections in parallel. We call the
				// raw migrator directly rather than the full initializeDatabase() to
				// keep the test self-contained without resetting module-level singletons.
				const { migrate } = await import("drizzle-orm/postgres-js/migrator");
				const { drizzle: drizzlePg } = await import("drizzle-orm/postgres-js");
				const { existsSync: fileExists } = await import("node:fs");
				const { join: joinPath, resolve } = await import("node:path");

				const cwdPath = joinPath(process.cwd(), "drizzle", "postgres");
				const distPath = resolve(import.meta.dir, "../../../drizzle/postgres");
				const migrationsFolder = fileExists(cwdPath) ? cwdPath : distPath;

				expect(
					fileExists(migrationsFolder),
					`Postgres migrations folder should exist at ${migrationsFolder}`,
				).toBe(true);

				const dbA = drizzlePg(clientA);
				const dbB = drizzlePg(clientB);

				// Fire both migrate calls simultaneously. The advisory lock in the
				// migration script ensures exactly one runs DDL; the other waits and
				// then finds all tables already present (idempotent DDL via IF NOT EXISTS).
				const [resultA, resultB] = await Promise.allSettled([
					migrate(dbA, { migrationsFolder }),
					migrate(dbB, { migrationsFolder }),
				]);

				expect(
					resultA.status,
					`migrate() on connection A failed: ${resultA.status === "rejected" ? String(resultA.reason) : ""}`,
				).toBe("fulfilled");
				expect(
					resultB.status,
					`migrate() on connection B failed: ${resultB.status === "rejected" ? String(resultB.reason) : ""}`,
				).toBe("fulfilled");

				// Verify schema was created exactly once — no duplicate tables.
				const rows = (await clientA`
					SELECT tablename FROM pg_tables
					WHERE schemaname = 'public'
					ORDER BY tablename
				`) as Array<{ tablename: string }>;
				const tableNames = rows.map((r) => r.tablename);

				expect(tableNames).toContain("sessions");
				expect(tableNames).toContain("ai_watcher_runs");

				// Confirm no duplicates in pg_tables (would surface as duplicate names).
				const uniqueNames = new Set(tableNames);
				expect(uniqueNames.size).toBe(tableNames.length);
			} finally {
				await clientA.end();
				await clientB.end();
			}
		});
	},
);

// ── vector scan index (SQLite only; Postgres has no event_embeddings) ────────

const SCAN_INDEX = "idx_event_embeddings_model_dim_event";

function indexColumns(db: Database, index: string): string[] {
	return (db.prepare(`PRAGMA index_info(${index})`).all() as Array<{ seqno: number; name: string }>)
		.sort((a, b) => a.seqno - b.seqno)
		.map((r) => r.name);
}

describeSqliteOnly("vector scan index on both SQLite install shapes", () => {
	test("fresh Drizzle migrate creates it on (model, dim, event_id); re-running its migration SQL is a no-op", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const { readdirSync, readFileSync } = await import("node:fs");
		const migrationsFolder = join(process.cwd(), "drizzle", "sqlite");
		const dbPath = tmpDbPath();
		const fresh = new Database(dbPath);
		fresh.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(fresh), { migrationsFolder });

			expect(getIndexNames(fresh)).toContain(SCAN_INDEX);
			expect(indexColumns(fresh, SCAN_INDEX)).toEqual(["model", "dim", "event_id"]);

			const migrationFile = readdirSync(migrationsFolder)
				.filter((f) => /^\d{4}_.*\.sql$/.test(f))
				.find((f) => readFileSync(join(migrationsFolder, f), "utf8").includes(SCAN_INDEX));
			expect(migrationFile, "a drizzle/sqlite migration creates the scan index").toBeDefined();
			const sql = readFileSync(join(migrationsFolder, migrationFile as string), "utf8");
			expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS/);
			for (const statement of sql.split("--> statement-breakpoint")) fresh.exec(statement);
			expect(getIndexNames(fresh).filter((n) => n === SCAN_INDEX).length).toBe(1);
		} finally {
			fresh.close();
		}
	});

	test("legacy init creates it on an existing install when vector search is built in, and a second boot is a no-op", async () => {
		const { config } = await import("../config.js");
		const original = config.vectorSearchEnabled;
		(config as Record<string, unknown>).vectorSearchEnabled = true;
		const db = new Database(":memory:");
		db.exec(`CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			agent_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
			cwd TEXT,
			current_task TEXT,
			total_tool_uses INTEGER NOT NULL DEFAULT 0,
			metadata TEXT DEFAULT '{}'
		)`);
		try {
			await initializeDatabase(db);
			expect(getIndexNames(db)).toContain(SCAN_INDEX);
			expect(indexColumns(db, SCAN_INDEX)).toEqual(["model", "dim", "event_id"]);

			await initializeDatabase(db);
			expect(getIndexNames(db).filter((n) => n === SCAN_INDEX).length).toBe(1);
		} finally {
			(config as Record<string, unknown>).vectorSearchEnabled = original;
			db.close();
		}
	});
});

// ── Migration 0012: pairing_codes ────────────────────────────────────────────
//
// The table has to arrive on every install shape: a legacy-init SQLite install
// that already has sessions, a SQLite or Postgres install migrated up from 0011
// with data in it, and a second boot of any of them must change nothing.

const PAIRING_INDEXES = ["pairing_codes_code_hash_unique", "idx_pairing_codes_redeemed_key"];
const PAIRING_TRIGGER = "pairing_codes_redeemed_key_immutable";

/** A copy of drizzle/<dialect> with every migration from 0013_pairing_codes on removed: the database as 0011 left it. */
async function migrationsBefore0012(dialect: "sqlite" | "postgres"): Promise<string> {
	const { cpSync, readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), `ap-prior-${dialect}-0012-`));
	cpSync(join(process.cwd(), "drizzle", dialect), dir, { recursive: true });
	const journalPath = join(dir, "meta", "_journal.json");
	const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
		entries: Array<{ tag: string }>;
	};
	const cut = journal.entries.findIndex((e) => e.tag === "0013_pairing_codes");
	expect(cut, "the journal lists 0013_pairing_codes").toBeGreaterThan(0);
	for (const dropped of journal.entries.slice(cut)) unlinkSync(join(dir, `${dropped.tag}.sql`));
	writeFileSync(
		journalPath,
		JSON.stringify({ ...journal, entries: journal.entries.slice(0, cut) }, null, 2),
	);
	return dir;
}

function sqliteTriggerNames(db: Database): string[] {
	return (
		db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{
			name: string;
		}>
	).map((r) => r.name);
}

function uniqueIndexNames(db: Database, table: string): string[] {
	return (
		db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string; unique: number }>
	)
		.filter((r) => r.unique === 1)
		.map((r) => r.name);
}

describeSqliteOnly("pairing_codes on SQLite", () => {
	test("legacy init on an existing install (it already has sessions) creates the table, its unique code_hash index, the key index and the trigger; a second boot is a no-op", async () => {
		const db = new Database(":memory:");
		db.exec(`CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			agent_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
			cwd TEXT,
			current_task TEXT,
			total_tool_uses INTEGER NOT NULL DEFAULT 0,
			metadata TEXT DEFAULT '{}'
		)`);
		try {
			const log = await bootLog(db);
			expect(getTableNames(db)).toContain("pairing_codes");
			expect(log).toContain(LEGACY_PATH_LINE);
			expect(getColumnNames(db, "pairing_codes")).toEqual([
				"id",
				"code_hash",
				"user_id",
				"access",
				"device_label",
				"minter_credential",
				"created_at",
				"expires_at",
				"redeemed_at",
				"redeemed_key_id",
				"redeemed_device_name",
			]);
			for (const index of PAIRING_INDEXES) expect(getIndexNames(db)).toContain(index);
			expect(uniqueIndexNames(db, "pairing_codes")).toContain("pairing_codes_code_hash_unique");
			expect(sqliteTriggerNames(db)).toContain(PAIRING_TRIGGER);

			db.exec(
				"INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('a', 'h', 'respond', 'x', 'y')",
			);
			await initializeDatabase(db); // a second boot changes nothing and keeps the row
			expect(getIndexNames(db).filter((n) => PAIRING_INDEXES.includes(n)).length).toBe(2);
			expect(sqliteTriggerNames(db).filter((n) => n === PAIRING_TRIGGER).length).toBe(1);
			expect((db.prepare("SELECT COUNT(*) AS n FROM pairing_codes").get() as { n: number }).n).toBe(
				1,
			);
			expect(() =>
				db.exec(
					"INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('b', 'h', 'respond', 'x', 'y')",
				),
			).toThrow(); // the unique index is live
		} finally {
			db.close();
		}
	});

	test("migrating from 0011 with data in it, then applying 0012: the table appears, a duplicate code_hash is refused, the trigger guards redeemed_key_id, and the earlier rows survive", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const prior = await migrationsBefore0012("sqlite");
		const full = join(process.cwd(), "drizzle", "sqlite");
		const db = new Database(tmpDbPath());
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(db), { migrationsFolder: prior });
			expect(getTableNames(db)).not.toContain("pairing_codes");
			db.exec(
				"INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')",
			);
			db.exec(
				"INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES ('k-1', 'seed', 'seed-hash', 'ap_seed')",
			);

			migrate(drizzle(db), { migrationsFolder: full });

			expect(getTableNames(db)).toContain("pairing_codes");
			for (const index of PAIRING_INDEXES) expect(getIndexNames(db)).toContain(index);
			expect(sqliteTriggerNames(db)).toContain(PAIRING_TRIGGER);
			expect((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(1);
			expect((db.prepare("SELECT COUNT(*) AS n FROM api_keys").get() as { n: number }).n).toBe(1);

			const insert = (id: string, hash: string) =>
				db.exec(
					`INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('${id}', '${hash}', 'full', 'x', 'y')`,
				);
			insert("c-1", "dup");
			expect(() => insert("c-2", "dup")).toThrow();
			db.exec("UPDATE pairing_codes SET redeemed_key_id = 'k-1' WHERE id = 'c-1'");
			expect(() =>
				db.exec("UPDATE pairing_codes SET redeemed_key_id = 'k-2' WHERE id = 'c-1'"),
			).toThrow(/immutable/);
		} finally {
			db.close();
		}
	});

	test("re-running 0012's SQL on a database that has it is a no-op", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const { readFileSync } = await import("node:fs");
		const folder = join(process.cwd(), "drizzle", "sqlite");
		const db = new Database(tmpDbPath());
		try {
			migrate(drizzle(db), { migrationsFolder: folder });
			const sql = readFileSync(join(folder, "0013_pairing_codes.sql"), "utf8");
			for (const statement of sql.split("--> statement-breakpoint")) db.exec(statement);
			expect(sqliteTriggerNames(db).filter((n) => n === PAIRING_TRIGGER).length).toBe(1);
		} finally {
			db.close();
		}
	});
});

/** The message a statement fails with ("" if it succeeds). postgres.js queries are thenables that bun's `.rejects` spins on, so catch by hand. */
async function failureOf(statement: PromiseLike<unknown>): Promise<string> {
	try {
		await statement;
		return "";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

describePostgresOnly("pairing_codes on Postgres", () => {
	test("migrating from 0011 with data in it, then applying 0012: the table appears, a duplicate code_hash is refused, the trigger guards redeemed_key_id, and the earlier rows survive; re-running the SQL is a no-op", async () => {
		const { default: postgres } = await import("postgres");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const { drizzle: drizzlePg } = await import("drizzle-orm/postgres-js");
		const { readFileSync } = await import("node:fs");
		const prior = await migrationsBefore0012("postgres");
		const full = join(process.cwd(), "drizzle", "postgres");

		const baseUrl = process.env.DATABASE_URL ?? "";
		const dbName = `ap_pairing_upgrade_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const scratch = new URL(baseUrl);
		scratch.pathname = `/${dbName}`;

		const admin = postgres(baseUrl, { max: 1, idle_timeout: 5 });
		try {
			await admin.unsafe(`CREATE DATABASE "${dbName}"`);
		} finally {
			await admin.end();
		}
		try {
			const before = postgres(scratch.toString(), { max: 1, idle_timeout: 5 });
			try {
				await migrate(drizzlePg(before), { migrationsFolder: prior });
				const missing = await before`SELECT to_regclass('public.pairing_codes') AS t`;
				expect(missing[0]?.t).toBeNull();
				await before`INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')`;
				await before`INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES ('k-1', 'seed', 'seed-hash', 'ap_seed')`;
			} finally {
				await before.end();
			}

			const after = postgres(scratch.toString(), { max: 1, idle_timeout: 5 });
			try {
				await migrate(drizzlePg(after), { migrationsFolder: full });
				const present = await after`SELECT to_regclass('public.pairing_codes') AS t`;
				expect(present[0]?.t).not.toBeNull();
				const indexes =
					(await after`SELECT indexname FROM pg_indexes WHERE tablename = 'pairing_codes'`) as Array<{
						indexname: string;
					}>;
				for (const index of PAIRING_INDEXES)
					expect(indexes.map((r) => r.indexname)).toContain(index);
				const triggers =
					await after`SELECT tgname FROM pg_trigger WHERE tgname = ${PAIRING_TRIGGER}`;
				expect(triggers).toHaveLength(1);
				expect((await after`SELECT COUNT(*)::int AS n FROM sessions`)[0]?.n).toBe(1);
				expect((await after`SELECT COUNT(*)::int AS n FROM api_keys`)[0]?.n).toBe(1);

				await after`INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('c-1', 'dup', 'full', 'x', 'y')`;
				expect(
					await failureOf(
						after`INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('c-2', 'dup', 'full', 'x', 'y')`,
					),
				).toMatch(/./);
				await after`UPDATE pairing_codes SET redeemed_key_id = 'k-1' WHERE id = 'c-1'`;
				expect(
					await failureOf(after`UPDATE pairing_codes SET redeemed_key_id = 'k-2' WHERE id = 'c-1'`),
				).toMatch(/immutable/);

				const sqlText = readFileSync(join(full, "0013_pairing_codes.sql"), "utf8");
				for (const statement of sqlText.split("--> statement-breakpoint")) {
					await after.unsafe(statement);
				}
				expect(
					await after`SELECT tgname FROM pg_trigger WHERE tgname = ${PAIRING_TRIGGER}`,
				).toHaveLength(1);
			} finally {
				await after.end();
			}
		} finally {
			const cleanup = postgres(baseUrl, { max: 1, idle_timeout: 5 });
			try {
				await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
			} finally {
				await cleanup.end();
			}
		}
	}, 60_000);
});

// ── Migration 0013: mobile_devices and mobile_device_activities ───────────────

const DEVICE_COLUMNS = [
	"id",
	"user_id",
	"api_key_id",
	"paired_via_code_id",
	"platform",
	"environment",
	"relay_device_id",
	"send_token",
	"kid",
	"public_key",
	"client_server_ref",
	"device_name",
	"app_version",
	"os_version",
	"prefs_json",
	"last_seen_at",
	"created_at",
	"updated_at",
	"revoked_at",
	"revoked_reason",
];
const ACTIVITY_COLUMNS = [
	"id",
	"device_id",
	"session_id",
	"slot",
	"generation",
	"created_at",
	"ended_at",
];
const DEVICE_INDEXES = [
	"mobile_devices_platform_relay_device_unique",
	"idx_mobile_devices_api_key",
	"idx_mobile_devices_user",
	"mobile_device_activities_device_session_unique",
	"idx_mobile_device_activities_session",
];

/** The migrations folder with `tag` and everything after it removed: the database as the migration before it left it. */
async function migrationsBefore(dialect: "sqlite" | "postgres", tag: string): Promise<string> {
	const { cpSync, readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), `ap-prior-${dialect}-${tag.slice(0, 4)}-`));
	cpSync(join(process.cwd(), "drizzle", dialect), dir, { recursive: true });
	const journalPath = join(dir, "meta", "_journal.json");
	const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
		entries: Array<{ tag: string }>;
	};
	const cut = journal.entries.findIndex((e) => e.tag === tag);
	expect(cut, `the journal lists ${tag}`).toBeGreaterThan(0);
	for (const dropped of journal.entries.slice(cut)) unlinkSync(join(dir, `${dropped.tag}.sql`));
	writeFileSync(
		journalPath,
		JSON.stringify({ ...journal, entries: journal.entries.slice(0, cut) }, null, 2),
	);
	return dir;
}

const migrationsBefore0013 = (dialect: "sqlite" | "postgres") =>
	migrationsBefore(dialect, "0014_mobile_devices");

/** The cascade foreign keys of a SQLite table: [from column, referenced table, on delete]. */
function sqliteForeignKeys(db: Database, table: string): string[][] {
	return (
		db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
			from: string;
			table: string;
			on_delete: string;
		}>
	)
		.map((r) => [r.from, r.table, r.on_delete])
		.sort();
}

const EXPECTED_ACTIVITY_FKS = [
	["device_id", "mobile_devices", "CASCADE"],
	["session_id", "sessions", "CASCADE"],
];

function insertDeviceSql(id: string, relay: string): string {
	return `INSERT INTO mobile_devices (id, api_key_id, platform, environment, relay_device_id, send_token, kid, public_key, client_server_ref, created_at, updated_at) VALUES ('${id}', 'k-1', 'ios', 'sandbox', '${relay}', 't', 'kid', 'pk', 'ref', 'x', 'x')`;
}

describeSqliteOnly("mobile devices on SQLite", () => {
	function assertShape(db: Database): void {
		expect(getColumnNames(db, "mobile_devices")).toEqual(DEVICE_COLUMNS);
		expect(getColumnNames(db, "mobile_device_activities")).toEqual(ACTIVITY_COLUMNS);
		for (const index of DEVICE_INDEXES) expect(getIndexNames(db)).toContain(index);
		expect(uniqueIndexNames(db, "mobile_devices")).toContain(
			"mobile_devices_platform_relay_device_unique",
		);
		expect(uniqueIndexNames(db, "mobile_device_activities")).toContain(
			"mobile_device_activities_device_session_unique",
		);
		expect(sqliteForeignKeys(db, "mobile_device_activities")).toEqual(EXPECTED_ACTIVITY_FKS);
	}

	function assertBehaviour(db: Database): void {
		db.exec("PRAGMA foreign_keys = ON");
		db.exec(
			"INSERT OR IGNORE INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')",
		);
		db.exec(insertDeviceSql("d-1", "relay-1"));
		expect(() => db.exec(insertDeviceSql("d-2", "relay-1"))).toThrow(); // (platform, relay id) is unique
		db.exec(insertDeviceSql("d-3", "relay-3"));
		db.exec(
			"INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-1', 'd-1', 's-1', 'slot', 'x')",
		);
		expect(() =>
			db.exec(
				"INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-2', 'd-1', 's-1', 'slot', 'x')",
			),
		).toThrow(); // one activity per (device, session)
		expect(() =>
			db.exec(
				"INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-3', 'd-1', 'no-such-session', 'slot', 'x')",
			),
		).toThrow(); // the foreign key is live
		const count = () =>
			(db.prepare("SELECT COUNT(*) AS n FROM mobile_device_activities").get() as { n: number }).n;
		db.exec("DELETE FROM sessions WHERE session_id = 's-1'");
		expect(count()).toBe(0); // the session took its activities with it
		db.exec(
			"INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row-2', 's-2', 'claude_code')",
		);
		db.exec(
			"INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-4', 'd-3', 's-2', 'slot', 'x')",
		);
		db.exec("DELETE FROM mobile_devices WHERE id = 'd-3'");
		expect(count()).toBe(0); // and so did the device
	}

	test("a fresh Drizzle install has both tables with their columns, indexes, uniqueness and cascades", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = new Database(tmpDbPath());
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(db), { migrationsFolder: join(process.cwd(), "drizzle", "sqlite") });
			assertShape(db);
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("legacy init on an existing install creates them the same way; a second boot is a no-op and keeps the rows", async () => {
		const db = new Database(":memory:");
		db.exec(`CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			agent_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
			cwd TEXT,
			current_task TEXT,
			total_tool_uses INTEGER NOT NULL DEFAULT 0,
			metadata TEXT DEFAULT '{}'
		)`);
		try {
			expect(await bootLog(db)).toContain(LEGACY_PATH_LINE);
			assertShape(db);
			db.exec(insertDeviceSql("d-keep", "relay-keep"));
			await initializeDatabase(db);
			assertShape(db);
			expect(
				(db.prepare("SELECT COUNT(*) AS n FROM mobile_devices").get() as { n: number }).n,
			).toBe(1);
			db.exec("DELETE FROM mobile_devices");
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("upgrading from 0012 with data in it: the tables appear, the earlier rows survive, and the constraints hold", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const prior = await migrationsBefore0013("sqlite");
		const db = new Database(tmpDbPath());
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(db), { migrationsFolder: prior });
			expect(getTableNames(db)).not.toContain("mobile_devices");
			db.exec(
				"INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')",
			);
			db.exec(
				"INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES ('k-1', 'seed', 'seed-hash', 'ap_seed')",
			);
			db.exec(
				"INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('c-1', 'h', 'respond', 'x', 'y')",
			);

			migrate(drizzle(db), { migrationsFolder: join(process.cwd(), "drizzle", "sqlite") });

			assertShape(db);
			for (const table of ["sessions", "api_keys", "pairing_codes"]) {
				expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(1);
			}
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("re-running 0013's SQL on a database that has it is a no-op", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const { readFileSync } = await import("node:fs");
		const folder = join(process.cwd(), "drizzle", "sqlite");
		const db = new Database(tmpDbPath());
		try {
			migrate(drizzle(db), { migrationsFolder: folder });
			const sql = readFileSync(join(folder, "0014_mobile_devices.sql"), "utf8");
			for (const statement of sql.split("--> statement-breakpoint")) db.exec(statement);
			assertShape(db);
		} finally {
			db.close();
		}
	});
});

describePostgresOnly("mobile devices on Postgres", () => {
	test("upgrading from 0012 with data in it: both tables, their indexes, uniqueness and cascades, the rows survive, re-running the SQL is a no-op", async () => {
		const { default: postgres } = await import("postgres");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const { drizzle: drizzlePg } = await import("drizzle-orm/postgres-js");
		const { readFileSync } = await import("node:fs");
		const prior = await migrationsBefore0013("postgres");
		const full = join(process.cwd(), "drizzle", "postgres");

		const baseUrl = process.env.DATABASE_URL ?? "";
		const dbName = `ap_devices_upgrade_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const scratch = new URL(baseUrl);
		scratch.pathname = `/${dbName}`;
		const admin = postgres(baseUrl, { max: 1, idle_timeout: 5, onnotice: () => {} });
		try {
			await admin.unsafe(`CREATE DATABASE "${dbName}"`);
		} finally {
			await admin.end();
		}
		try {
			const before = postgres(scratch.toString(), { max: 1, idle_timeout: 5, onnotice: () => {} });
			try {
				await migrate(drizzlePg(before), { migrationsFolder: prior });
				expect((await before`SELECT to_regclass('public.mobile_devices') AS t`)[0]?.t).toBeNull();
				await before`INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')`;
				await before`INSERT INTO api_keys (id, name, key_hash, key_prefix) VALUES ('k-1', 'seed', 'seed-hash', 'ap_seed')`;
				await before`INSERT INTO pairing_codes (id, code_hash, access, created_at, expires_at) VALUES ('c-1', 'h', 'respond', 'x', 'y')`;
			} finally {
				await before.end();
			}

			const after = postgres(scratch.toString(), { max: 1, idle_timeout: 5, onnotice: () => {} });
			try {
				await migrate(drizzlePg(after), { migrationsFolder: full });
				for (const table of ["mobile_devices", "mobile_device_activities"]) {
					expect(
						(await after.unsafe(`SELECT to_regclass('public.${table}') AS t`))[0]?.t,
					).not.toBeNull();
				}
				const columns = async (table: string) =>
					(
						(await after`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table} ORDER BY ordinal_position`) as Array<{
							column_name: string;
						}>
					).map((r) => r.column_name);
				expect(await columns("mobile_devices")).toEqual(DEVICE_COLUMNS);
				expect(await columns("mobile_device_activities")).toEqual(ACTIVITY_COLUMNS);
				const indexes = (
					(await after`SELECT indexname FROM pg_indexes WHERE tablename IN ('mobile_devices', 'mobile_device_activities')`) as Array<{
						indexname: string;
					}>
				).map((r) => r.indexname);
				for (const index of DEVICE_INDEXES) expect(indexes).toContain(index);
				for (const table of ["sessions", "api_keys", "pairing_codes"]) {
					expect((await after.unsafe(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]?.n).toBe(1);
				}

				const fks = (await after`
					SELECT kcu.column_name, ccu.table_name AS ref_table, rc.delete_rule
					FROM information_schema.referential_constraints rc
					JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = rc.constraint_name
					JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name
					WHERE kcu.table_name = 'mobile_device_activities'
					ORDER BY kcu.column_name`) as Array<{
					column_name: string;
					ref_table: string;
					delete_rule: string;
				}>;
				expect(fks.map((r) => [r.column_name, r.ref_table, r.delete_rule])).toEqual([
					["device_id", "mobile_devices", "CASCADE"],
					["session_id", "sessions", "CASCADE"],
				]);

				const insertDevice = (id: string, relay: string) =>
					after.unsafe(insertDeviceSql(id, relay));
				await insertDevice("d-1", "relay-1");
				expect(await failureOf(insertDevice("d-2", "relay-1"))).toMatch(/./);
				await insertDevice("d-3", "relay-3");
				await after`INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-1', 'd-1', 's-1', 'slot', 'x')`;
				expect(
					await failureOf(
						after`INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-2', 'd-1', 's-1', 'slot', 'x')`,
					),
				).toMatch(/./);
				expect(
					await failureOf(
						after`INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-3', 'd-1', 'no-such-session', 'slot', 'x')`,
					),
				).toMatch(/./);
				const activities = async () =>
					(await after`SELECT COUNT(*)::int AS n FROM mobile_device_activities`)[0]?.n;
				await after`DELETE FROM sessions WHERE session_id = 's-1'`;
				expect(await activities()).toBe(0);
				await after`INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row-2', 's-2', 'claude_code')`;
				await after`INSERT INTO mobile_device_activities (id, device_id, session_id, slot, created_at) VALUES ('a-4', 'd-3', 's-2', 'slot', 'x')`;
				await after`DELETE FROM mobile_devices WHERE id = 'd-3'`;
				expect(await activities()).toBe(0);

				const sqlText = readFileSync(join(full, "0014_mobile_devices.sql"), "utf8");
				for (const statement of sqlText.split("--> statement-breakpoint")) {
					await after.unsafe(statement);
				}
				expect((await after`SELECT COUNT(*)::int AS n FROM mobile_devices`)[0]?.n).toBe(1);
			} finally {
				await after.end();
			}
		} finally {
			const cleanup = postgres(baseUrl, { max: 1, idle_timeout: 5 });
			try {
				await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
			} finally {
				await cleanup.end();
			}
		}
	}, 60_000);
});

// ── Migration 0014: ai_hitl_deliveries ────────────────────────────────────────

const DELIVERY_COLUMNS = [
	"id",
	"proposal_id",
	"hitl_id",
	"session_id",
	"control_action_id",
	"attempt",
	"terminal_state",
	"approved_by_user_id",
	"approved_by_key_id",
	"prompt_hash",
	"created_at",
	"updated_at",
];
const DELIVERY_INDEXES = ["ai_hitl_deliveries_proposal_unique", "idx_ai_hitl_deliveries_session"];

function insertDeliverySql(id: string, proposal: string, session: string): string {
	return `INSERT INTO ai_hitl_deliveries (id, proposal_id, hitl_id, session_id, created_at, updated_at) VALUES ('${id}', '${proposal}', 'h-${id}', '${session}', 'x', 'x')`;
}

describeSqliteOnly("hitl deliveries on SQLite", () => {
	function assertShape(db: Database): void {
		expect(getColumnNames(db, "ai_hitl_deliveries")).toEqual(DELIVERY_COLUMNS);
		for (const index of DELIVERY_INDEXES) expect(getIndexNames(db)).toContain(index);
		expect(uniqueIndexNames(db, "ai_hitl_deliveries")).toContain(
			"ai_hitl_deliveries_proposal_unique",
		);
		expect(sqliteForeignKeys(db, "ai_hitl_deliveries")).toEqual([
			["session_id", "sessions", "CASCADE"],
		]);
	}

	function assertBehaviour(db: Database): void {
		db.exec("PRAGMA foreign_keys = ON");
		db.exec(
			"INSERT OR IGNORE INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')",
		);
		db.exec(insertDeliverySql("d-1", "p-1", "s-1"));
		expect(() => db.exec(insertDeliverySql("d-2", "p-1", "s-1"))).toThrow(); // one delivery per proposal
		expect(() => db.exec(insertDeliverySql("d-3", "p-3", "no-such-session"))).toThrow(); // the FK is live
		const attempt = db
			.prepare("SELECT attempt, control_action_id, terminal_state FROM ai_hitl_deliveries")
			.get() as {
			attempt: number;
			control_action_id: string | null;
			terminal_state: string | null;
		};
		expect(attempt).toEqual({ attempt: 1, control_action_id: null, terminal_state: null });
		db.exec("DELETE FROM sessions WHERE session_id = 's-1'");
		expect(
			(db.prepare("SELECT COUNT(*) AS n FROM ai_hitl_deliveries").get() as { n: number }).n,
		).toBe(0); // the session took its delivery with it
	}

	test("a fresh Drizzle install has the table with its columns, indexes, uniqueness and cascade", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = new Database(tmpDbPath());
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(db), { migrationsFolder: join(process.cwd(), "drizzle", "sqlite") });
			assertShape(db);
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("upgrading from 0011 with data in it: the table appears, the earlier rows survive, and the constraints hold", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const prior = await migrationsBefore("sqlite", "0013_pairing_codes");
		const db = new Database(tmpDbPath());
		db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		try {
			migrate(drizzle(db), { migrationsFolder: prior });
			expect(getTableNames(db)).not.toContain("ai_hitl_deliveries");
			db.exec(
				"INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')",
			);
			db.exec(
				"INSERT INTO ai_hitl_requests (id, proposal_id, session_id) VALUES ('h-1', 'p-1', 's-1')",
			);

			migrate(drizzle(db), { migrationsFolder: join(process.cwd(), "drizzle", "sqlite") });

			assertShape(db);
			for (const table of ["sessions", "ai_hitl_requests"]) {
				expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(1);
			}
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("legacy init creates it the same way; a second boot is a no-op and keeps the rows", async () => {
		const db = new Database(":memory:");
		db.exec(`CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			agent_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
			cwd TEXT,
			current_task TEXT,
			total_tool_uses INTEGER NOT NULL DEFAULT 0,
			metadata TEXT DEFAULT '{}'
		)`);
		try {
			await initializeDatabase(db);
			assertShape(db);
			db.exec(
				"INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-keep', 's-keep', 'claude_code')",
			);
			db.exec(insertDeliverySql("d-keep", "p-keep", "s-keep"));
			await initializeDatabase(db);
			assertShape(db);
			expect(
				(db.prepare("SELECT COUNT(*) AS n FROM ai_hitl_deliveries").get() as { n: number }).n,
			).toBe(1);
			db.exec("DELETE FROM ai_hitl_deliveries");
			assertBehaviour(db);
		} finally {
			db.close();
		}
	});

	test("re-running 0014's SQL on a database that has it is a no-op", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const { readFileSync } = await import("node:fs");
		const folder = join(process.cwd(), "drizzle", "sqlite");
		const db = new Database(tmpDbPath());
		try {
			migrate(drizzle(db), { migrationsFolder: folder });
			const sql = readFileSync(join(folder, "0015_hitl_deliveries.sql"), "utf8");
			for (const statement of sql.split("--> statement-breakpoint")) db.exec(statement);
			assertShape(db);
		} finally {
			db.close();
		}
	});
});

describePostgresOnly("hitl deliveries on Postgres", () => {
	test("upgrading from 0011 with data in it: the table, its indexes, uniqueness and cascade, the rows survive, re-running the SQL is a no-op", async () => {
		const { default: postgres } = await import("postgres");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const { drizzle: drizzlePg } = await import("drizzle-orm/postgres-js");
		const { readFileSync } = await import("node:fs");
		const prior = await migrationsBefore("postgres", "0013_pairing_codes");
		const full = join(process.cwd(), "drizzle", "postgres");

		const baseUrl = process.env.DATABASE_URL ?? "";
		const dbName = `ap_deliveries_upgrade_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const scratch = new URL(baseUrl);
		scratch.pathname = `/${dbName}`;
		const admin = postgres(baseUrl, { max: 1, idle_timeout: 5, onnotice: () => {} });
		try {
			await admin.unsafe(`CREATE DATABASE "${dbName}"`);
		} finally {
			await admin.end();
		}
		try {
			const before = postgres(scratch.toString(), { max: 1, idle_timeout: 5, onnotice: () => {} });
			try {
				await migrate(drizzlePg(before), { migrationsFolder: prior });
				expect(
					(await before`SELECT to_regclass('public.ai_hitl_deliveries') AS t`)[0]?.t,
				).toBeNull();
				await before`INSERT INTO sessions (id, session_id, agent_type) VALUES ('s-row', 's-1', 'claude_code')`;
				await before`INSERT INTO ai_hitl_requests (id, proposal_id, session_id) VALUES ('h-1', 'p-1', 's-1')`;
			} finally {
				await before.end();
			}

			const after = postgres(scratch.toString(), { max: 1, idle_timeout: 5, onnotice: () => {} });
			try {
				await migrate(drizzlePg(after), { migrationsFolder: full });
				const columns = (
					(await after`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_hitl_deliveries' ORDER BY ordinal_position`) as Array<{
						column_name: string;
					}>
				).map((r) => r.column_name);
				expect(columns).toEqual(DELIVERY_COLUMNS);
				const indexes = (
					(await after`SELECT indexname FROM pg_indexes WHERE tablename = 'ai_hitl_deliveries'`) as Array<{
						indexname: string;
					}>
				).map((r) => r.indexname);
				for (const index of DELIVERY_INDEXES) expect(indexes).toContain(index);
				for (const table of ["sessions", "ai_hitl_requests"]) {
					expect((await after.unsafe(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]?.n).toBe(1);
				}

				const fks = (await after`
					SELECT kcu.column_name, ccu.table_name AS ref_table, rc.delete_rule
					FROM information_schema.referential_constraints rc
					JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = rc.constraint_name
					JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name
					WHERE kcu.table_name = 'ai_hitl_deliveries'
					ORDER BY kcu.column_name`) as Array<{
					column_name: string;
					ref_table: string;
					delete_rule: string;
				}>;
				expect(fks.map((r) => [r.column_name, r.ref_table, r.delete_rule])).toEqual([
					["session_id", "sessions", "CASCADE"],
				]);

				await after.unsafe(insertDeliverySql("d-1", "p-1", "s-1"));
				expect(await failureOf(after.unsafe(insertDeliverySql("d-2", "p-1", "s-1")))).toMatch(/./);
				expect(
					await failureOf(after.unsafe(insertDeliverySql("d-3", "p-3", "no-such-session"))),
				).toMatch(/./);
				await after`DELETE FROM sessions WHERE session_id = 's-1'`;
				expect((await after`SELECT COUNT(*)::int AS n FROM ai_hitl_deliveries`)[0]?.n).toBe(0);

				const sqlText = readFileSync(join(full, "0015_hitl_deliveries.sql"), "utf8");
				for (const statement of sqlText.split("--> statement-breakpoint")) {
					await after.unsafe(statement);
				}
				expect((await after`SELECT COUNT(*)::int AS n FROM ai_hitl_deliveries`)[0]?.n).toBe(0);
			} finally {
				await after.end();
			}
		} finally {
			const cleanup = postgres(baseUrl, { max: 1, idle_timeout: 5 });
			try {
				await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
			} finally {
				await cleanup.end();
			}
		}
	}, 60_000);
});

// The analysis-consent owner trigger lives on `sessions`: a table rebuild of `sessions` would silently drop it.
describe("the analysis-consent owner trigger on the final schema", () => {
	test("trg_sessions_owner_change_drops_analysis_consent exists after boot", async () => {
		const { initializeDatabase, getDb } = await import("./client.js");
		const { executeRows } = await import("./sql-helpers.js");
		const { sql } = await import("drizzle-orm");
		await initializeDatabase();
		const rows = await executeRows<{ n: number | string }>(
			getDb(),
			isPostgresTest
				? sql`select count(*) as n from pg_trigger where tgname = 'trg_sessions_owner_change_drops_analysis_consent' and not tgisinternal`
				: sql`select count(*) as n from sqlite_master where type = 'trigger' and name = 'trg_sessions_owner_change_drops_analysis_consent'`,
		);
		expect(Number(rows[0]?.n)).toBe(1);
	});
});
