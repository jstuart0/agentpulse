/**
 * The plan of the real held-session read (the statement `listWatcherHeldSessions` runs), on both SQLite
 * boot paths: an existing install that ran the legacy init (persistent indexes on ai_hitl_requests) and a
 * fresh Drizzle-born one (no index there; SQLite may build an automatic one, D37). Either way the
 * request table must be searched by session_id, never scanned.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import "./ai/__test_db.js";
import type { Actor } from "../auth/actor.js";
import { isSqliteTest } from "../test-utils/backend.js";

const { initializeDatabase } = await import("../db/client.js");
const { _watcherHeldStatementForTest } = await import("./session-tracker.js");

const VIEWER: Actor = { userId: "u-admin", label: "user", role: "admin", mode: "team" };
const MIGRATIONS = resolve(import.meta.dir, "../../../drizzle/sqlite");

function legacyHandle(): Database {
	const db = new Database(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(`CREATE TABLE sessions (
		id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, display_name TEXT,
		agent_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', cwd TEXT, transcript_path TEXT,
		model TEXT, started_at TEXT NOT NULL DEFAULT (datetime('now')),
		last_activity_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT, semantic_status TEXT,
		current_task TEXT, plan_summary TEXT, total_tool_uses INTEGER NOT NULL DEFAULT 0,
		metadata TEXT DEFAULT '{}'
	)`);
	return db;
}

/** A realistic table: many closed requests accumulated over time, and a handful still open. */
function seed(db: Database): void {
	const SESSIONS = 3000;
	const OPEN = 5;
	const insertSession = db.prepare(
		"INSERT INTO sessions (id, session_id, agent_type) VALUES (?, ?, 'claude_code')",
	);
	const insertRequest = db.prepare(
		"INSERT INTO ai_hitl_requests (id, proposal_id, session_id, status) VALUES (?, ?, ?, ?)",
	);
	db.transaction(() => {
		for (let i = 0; i < SESSIONS; i++) {
			insertSession.run(`id-${i}`, `s-${i}`);
			insertRequest.run(`h-${i}`, `p-${i}`, `s-${i}`, i < OPEN ? "awaiting_reply" : "declined");
		}
	})();
	db.exec("ANALYZE");
}

function planOf(db: Database): string {
	const statement = _watcherHeldStatementForTest({ viewer: VIEWER }, [], new Date());
	if (!statement) throw new Error("no statement for a viewer");
	const rows = drizzle(db).all(sql`EXPLAIN QUERY PLAN ${statement}`) as Array<{ detail: string }>;
	return rows.map((r) => r.detail).join("\n");
}

describe.skipIf(!isSqliteTest)("the held-session statement's plan", () => {
	test("legacy-init install: the request table is searched through a persistent index", async () => {
		const db = legacyHandle();
		await initializeDatabase(db);
		seed(db);
		const plan = planOf(db);
		expect(plan).toMatch(
			/SEARCH ai_hitl_requests (?:EXISTS )?USING INDEX idx_ai_hitl_requests_\w+ \(session_id=\?/,
		);
		expect(plan).not.toMatch(/SCAN ai_hitl_requests(?! USING)/);
	});

	test("fresh Drizzle install: no full scan of the request table (an automatic index is accepted)", () => {
		const db = new Database(":memory:");
		db.exec("PRAGMA foreign_keys = ON");
		migrate(drizzle(db), { migrationsFolder: MIGRATIONS });
		seed(db);
		const plan = planOf(db);
		expect(plan).toMatch(/SEARCH ai_hitl_requests (?:EXISTS )?USING .*\(session_id=\?/);
		expect(plan).not.toMatch(/SCAN ai_hitl_requests(?! USING)/);
	});
});
