/**
 * Migration "analysis_worklog" (AGEN-166): the work-log columns on `ai_analysis_runs`, the unique schedule key, the
 * lookup index, and the two work-log tables, on both dialects. Found by tag, not number (renumbered at merge).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import "./__test_db.js";
import { describePostgresOnly } from "../test-utils/backend.js";

const { getDb, initializeDatabase } = await import("./client.js");
const { executeRows } = await import("./sql-helpers.js");
const { ANALYSIS_DDL_SQLITE, ANALYSIS_WORKLOG_DDL_SQLITE, ANALYSIS_WORKLOG_EDITS_DDL_SQLITE } =
	await import("./analysis-ddl.js");

/** The legacy init's statements for every analysis migration, in order. */
const LEGACY_STATEMENTS = [
	...ANALYSIS_DDL_SQLITE,
	...ANALYSIS_WORKLOG_DDL_SQLITE,
	...ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
];
const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-worklog-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const TAG_SUFFIX = "_analysis_worklog";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

function entryFor(dialect: "sqlite" | "postgres") {
	const journal = JSON.parse(
		readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
	) as Journal;
	return { journal, entry: journal.entries.find((e) => e.tag.endsWith(TAG_SUFFIX)) };
}

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: the entry follows the reports migration, is newer than every earlier entry, and has its file and snapshot`, () => {
			const { journal, entry } = entryFor(dialect);
			expect(entry).toBeDefined();
			if (!entry) return;
			const earlier = journal.entries.filter((e) => e.idx < entry.idx);
			expect(earlier.length).toBe(entry.idx);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry.when);
			expect(earlier.some((e) => e.tag.endsWith("_analysis_reports"))).toBe(true);
			expect(existsSync(join(ROOT, dialect, `${entry.tag}.sql`))).toBe(true);
			expect(existsSync(join(ROOT, dialect, `meta/${entry.tag.slice(0, 4)}_snapshot.json`))).toBe(
				true,
			);
		});

		test(`${dialect}: the SQL adds the six columns, the unique schedule key, the lookup index and the two tables`, () => {
			const { entry } = entryFor(dialect);
			const text = readFileSync(join(ROOT, dialect, `${entry?.tag}.sql`), "utf8");
			for (const needle of [
				"analysis_worklog_settings",
				"analysis_worklog_zones",
				"kind",
				"worklog_date",
				"worklog_timezone",
				"no_sessions",
				"schedule_key",
				"priority",
				"uq_ai_analysis_runs_schedule_key",
				"idx_ai_analysis_runs_worklog",
				"idx_ai_analysis_runs_updated",
				"idx_ai_analysis_runs_subject_cap_date",
				"idx_ai_analysis_runs_unpurged",
			]) {
				expect(text, needle).toContain(needle);
			}
			expect(text).toMatch(/UNIQUE INDEX/i);
		});
	}
});

describe("SQLite: Drizzle migrate and the legacy init build the same columns and indexes", () => {
	test("run table columns, in order, and the two tables", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, "born.db"));
		born.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });
		const legacy = new Database(join(TMP, "legacy.db"));
		legacy.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY, owner_user_id TEXT);");
		for (const statement of LEGACY_STATEMENTS) {
			legacy.exec(statement);
		}
		const cols = (db: Database, t: string) =>
			db
				.prepare(
					`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk FROM pragma_table_info('${t}') ORDER BY cid`,
				)
				.all();
		const norm = (value: unknown) =>
			JSON.parse(JSON.stringify(value, (_k, v) => (v === "false" ? "0" : v === "true" ? "1" : v)));
		for (const t of ["ai_analysis_runs", "analysis_worklog_settings", "analysis_worklog_zones"]) {
			expect(norm(cols(legacy, t)), t).toEqual(norm(cols(born, t)));
		}
		const idx = (db: Database) =>
			db
				.prepare(
					`SELECT name, "unique" AS u FROM pragma_index_list('ai_analysis_runs') WHERE name NOT LIKE 'sqlite_%' ORDER BY name`,
				)
				.all();
		expect(idx(legacy)).toEqual(idx(born));
		born.close();
		legacy.close();
	});

	test("the init is safe to run again", () => {
		const db = new Database(join(TMP, "again.db"));
		db.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY, owner_user_id TEXT);");
		for (const statement of LEGACY_STATEMENTS) {
			db.exec(statement);
		}
		for (const statement of LEGACY_STATEMENTS) {
			try {
				db.exec(statement);
			} catch (error) {
				expect(String(error)).toMatch(/duplicate column name/i);
			}
		}
		db.close();
	});
});

describe("the booted database enforces the schedule key", () => {
	test("an equal schedule key conflicts, null keys never do, and the defaults are report / not no_sessions / priority 1", async () => {
		await initializeDatabase();
		const stamp = new Date().toISOString();
		const insert = (id: string, subject: string, key: string | null) =>
			executeRows(
				getDb(),
				sql`INSERT INTO ai_analysis_runs (id, subject, cap_date, time_from, time_to, created_at, updated_at, schedule_key) VALUES (${id}, ${subject}, '2026-12-01', ${stamp}, ${stamp}, ${stamp}, ${stamp}, ${key})`,
			);
		const ids = ["wl-a", "wl-b", "wl-c", "wl-d"];
		try {
			await insert("wl-a", "wl-subject", "worklog:wl-subject:2026-12-01:auto:1");
			await expect(
				insert("wl-b", "wl-subject", "worklog:wl-subject:2026-12-01:auto:1"),
			).rejects.toThrow();
			await insert("wl-c", "wl-subject", null);
			await insert("wl-d", "wl-subject", null);
			const rows = await executeRows<{ kind: string; no_sessions: unknown; priority: number }>(
				getDb(),
				sql`SELECT kind, no_sessions, priority FROM ai_analysis_runs WHERE id = 'wl-c'`,
			);
			expect(rows[0]?.kind).toBe("report");
			expect(Number(rows[0]?.priority)).toBe(1);
			expect([0, false]).toContain(rows[0]?.no_sessions as number | boolean);
		} finally {
			for (const id of ids) {
				await executeRows(getDb(), sql`DELETE FROM ai_analysis_runs WHERE id = ${id}`);
			}
		}
	});
});

describePostgresOnly("Postgres: the objects exist after boot", () => {
	test("columns, unique index and both tables", async () => {
		await initializeDatabase();
		const cols = await executeRows<{ column_name: string }>(
			getDb(),
			sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_analysis_runs' AND column_name IN ('kind','worklog_date','worklog_timezone','no_sessions','schedule_key','priority')`,
		);
		expect(cols.map((c) => c.column_name).sort()).toEqual(
			[
				"kind",
				"no_sessions",
				"priority",
				"schedule_key",
				"worklog_date",
				"worklog_timezone",
			].sort(),
		);
		const idx = await executeRows<{ indexname: string }>(
			getDb(),
			sql`SELECT indexname FROM pg_indexes WHERE tablename = 'ai_analysis_runs' AND indexname IN ('uq_ai_analysis_runs_schedule_key','idx_ai_analysis_runs_worklog','idx_ai_analysis_runs_updated','idx_ai_analysis_runs_subject_cap_date','idx_ai_analysis_runs_unpurged')`,
		);
		expect(idx).toHaveLength(5);
		const tables = await executeRows<{ table_name: string }>(
			getDb(),
			sql`SELECT table_name FROM information_schema.tables WHERE table_name IN ('analysis_worklog_settings','analysis_worklog_zones')`,
		);
		expect(tables).toHaveLength(2);
	});
});
