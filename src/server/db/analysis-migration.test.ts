/**
 * Migration "analysis_reports" (AGEN-165): the consent, quota and run tables on both dialects. Found by its tag, not
 * by number (other campaigns add migrations and the number is renumbered at merge): the journal index is the previous
 * entry's plus one, `when` is newer than every earlier entry, the SQL has what the plan says, and the legacy SQLite
 * init builds the same columns, indexes and trigger. Mirrors fork-tool-calls-migration.test.ts.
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
const {
	ANALYSIS_DDL_SQLITE,
	ANALYSIS_OWNER_TRIGGER_NAME,
	ANALYSIS_OWNER_TRIGGER_SQLITE,
	ANALYSIS_OWNER_TRIGGER_STATEMENTS_POSTGRES,
	ANALYSIS_WORKLOG_DDL_SQLITE,
	ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
} = await import("./analysis-ddl.js");

/** The legacy init's statements for every analysis migration, in order. */
const LEGACY_STATEMENTS = [
	...ANALYSIS_DDL_SQLITE,
	...ANALYSIS_WORKLOG_DDL_SQLITE,
	...ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
];
const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-analysis-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const TAG_SUFFIX = "_analysis_reports";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

function entryFor(dialect: "sqlite" | "postgres") {
	const journal = JSON.parse(
		readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
	) as Journal;
	const entry = journal.entries.find((e) => e.tag.endsWith(TAG_SUFFIX));
	return { journal, entry };
}

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: the entry follows the previous one by one, is newer than every earlier entry, and has its file and snapshot`, () => {
			const { journal, entry } = entryFor(dialect);
			expect(entry).toBeDefined();
			if (!entry) return;
			const earlier = journal.entries.filter((e) => e.idx < entry.idx);
			expect(earlier.length).toBe(entry.idx);
			expect(entry.idx).toBe(Math.max(...earlier.map((e) => e.idx)) + 1);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry.when);
			expect(existsSync(join(ROOT, dialect, `${entry.tag}.sql`))).toBe(true);
			const num = entry.tag.slice(0, 4);
			expect(existsSync(join(ROOT, dialect, `meta/${num}_snapshot.json`))).toBe(true);
			expect(journal.entries.filter((e) => e.tag.startsWith(`${num}_`))).toHaveLength(1);
		});

		test(`${dialect}: the SQL makes the four tables, the one cascade to sessions, the unique active slot and the trigger`, () => {
			const { entry } = entryFor(dialect);
			const sqlText = readFileSync(join(ROOT, dialect, `${entry?.tag}.sql`), "utf8");
			for (const t of [
				"analysis_consents",
				"ai_analysis_quota",
				"ai_analysis_runs",
				"ai_analysis_run_sessions",
			]) {
				expect(sqlText).toMatch(new RegExp(`CREATE TABLE [\`"]${t}[\`"]`));
			}
			expect(sqlText).toMatch(/REFERENCES [`"](?:public[`"]\.[`"])?sessions[`"]/);
			expect(sqlText).toMatch(/CREATE UNIQUE INDEX [`"]uq_ai_analysis_runs_active_subject[`"]/);
			expect(sqlText).toContain("trg_sessions_owner_change_drops_analysis_consent");
		});
	}

	test("sqlite: the migration holds the trigger statement verbatim", () => {
		const { entry } = entryFor("sqlite");
		expect(readFileSync(join(ROOT, "sqlite", `${entry?.tag}.sql`), "utf8")).toContain(
			ANALYSIS_OWNER_TRIGGER_SQLITE,
		);
	});

	test("postgres: the migration holds every trigger statement verbatim", () => {
		const { entry } = entryFor("postgres");
		const text = readFileSync(join(ROOT, "postgres", `${entry?.tag}.sql`), "utf8");
		for (const statement of ANALYSIS_OWNER_TRIGGER_STATEMENTS_POSTGRES) {
			expect(text).toContain(statement);
		}
	});
});

describe("SQLite: the Drizzle migration and the legacy init build the same schema", () => {
	const TABLES = [
		"analysis_consents",
		"ai_analysis_quota",
		"ai_analysis_runs",
		"ai_analysis_run_sessions",
	];

	function shape(db: Database) {
		const out: Record<string, unknown> = {};
		for (const t of TABLES) {
			out[t] = {
				columns: db
					.prepare(
						`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk FROM pragma_table_info('${t}') ORDER BY cid`,
					)
					.all(),
				indexes: db
					.prepare(
						`SELECT name, "unique" AS u FROM pragma_index_list('${t}') WHERE name NOT LIKE 'sqlite_%' ORDER BY name`,
					)
					.all(),
				fks: db
					.prepare(
						`SELECT "table" AS t, "from" AS f, on_delete AS d FROM pragma_foreign_key_list('${t}')`,
					)
					.all(),
			};
		}
		return out;
	}

	test("columns (order, type, nullability), indexes, cascades and the trigger are identical", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, "born.db"));
		born.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });

		const legacy = new Database(join(TMP, "legacy.db"));
		legacy.exec(
			"PRAGMA foreign_keys = ON; CREATE TABLE sessions (session_id TEXT PRIMARY KEY, owner_user_id TEXT);",
		);
		for (const statement of LEGACY_STATEMENTS) {
			legacy.exec(statement);
		}
		// Safe to run again: the init runs on every boot, and treats "duplicate column name" as replayed.
		for (const statement of LEGACY_STATEMENTS) {
			try {
				legacy.exec(statement);
			} catch (error) {
				if (!/duplicate column name/i.test(String(error))) throw error;
			}
		}

		const norm = (value: unknown) =>
			JSON.parse(JSON.stringify(value, (_k, v) => (v === "false" ? "0" : v === "true" ? "1" : v)));
		expect(norm(shape(legacy))).toEqual(norm(shape(born)));

		const triggers = (db: Database) =>
			db
				.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND name = ?`)
				.all(ANALYSIS_OWNER_TRIGGER_NAME);
		expect(triggers(born)).toEqual([{ name: ANALYSIS_OWNER_TRIGGER_NAME }]);
		expect(triggers(legacy)).toEqual(triggers(born));
		born.close();
		legacy.close();
	});

	test("the trigger deletes the consent on a real owner change, and on null to user, not on a same-owner update", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = new Database(join(TMP, "trigger.db"));
		db.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(db), { migrationsFolder: join(ROOT, "sqlite") });
		const seed = (id: string, owner: string | null) => {
			db.exec(
				`INSERT INTO sessions (id, session_id, agent_type, owner_user_id) VALUES ('${id}', '${id}', 'claude_code', ${owner === null ? "NULL" : `'${owner}'`})`,
			);
			db.exec(
				`INSERT INTO analysis_consents (session_id, granted_for_owner_id, granted_at) VALUES ('${id}', ${owner === null ? "NULL" : `'${owner}'`}, 'x')`,
			);
		};
		const has = (id: string) =>
			(
				db.prepare("SELECT count(*) AS n FROM analysis_consents WHERE session_id = ?").get(id) as {
					n: number;
				}
			).n;
		seed("a", "u1");
		db.exec("UPDATE sessions SET owner_user_id = 'u1' WHERE session_id = 'a'");
		expect(has("a")).toBe(1);
		db.exec("UPDATE sessions SET owner_user_id = 'u2' WHERE session_id = 'a'");
		expect(has("a")).toBe(0);
		seed("b", null);
		db.exec("UPDATE sessions SET owner_user_id = NULL WHERE session_id = 'b'");
		expect(has("b")).toBe(1);
		db.exec("UPDATE sessions SET owner_user_id = 'u1' WHERE session_id = 'b'");
		expect(has("b")).toBe(0);
		// A cascade still works.
		seed("c", "u1");
		db.exec("DELETE FROM sessions WHERE session_id = 'c'");
		expect(has("c")).toBe(0);
		db.close();
	});
});

describe("the process database has the tables and the trigger, on whichever dialect it runs", () => {
	test("they exist and can be read", async () => {
		await initializeDatabase();
		for (const t of [
			"analysis_consents",
			"ai_analysis_quota",
			"ai_analysis_runs",
			"ai_analysis_run_sessions",
		]) {
			const rows = await executeRows<{ n: number }>(
				getDb(),
				sql.raw(`select count(*) as n from ${t}`),
			);
			expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(0);
		}
	});
});

describePostgresOnly("Postgres: the schema matches the migration", () => {
	test("the active slot is unique, the cascade is present and the trigger function exists", async () => {
		await initializeDatabase();
		const idx = await executeRows<{ indexname: string; indexdef: string }>(
			getDb(),
			sql`select indexname, indexdef from pg_indexes where tablename = 'ai_analysis_runs'`,
		);
		const active = idx.find((r) => r.indexname === "uq_ai_analysis_runs_active_subject");
		expect(active?.indexdef).toContain("UNIQUE");
		const fk = await executeRows<{ confdeltype: string }>(
			getDb(),
			sql`select confdeltype from pg_constraint where conrelid = 'analysis_consents'::regclass and contype = 'f'`,
		);
		expect(fk.map((r) => r.confdeltype)).toEqual(["c"]);
		const trg = await executeRows<{ n: number | string }>(
			getDb(),
			sql`select count(*) as n from pg_trigger where tgname = ${ANALYSIS_OWNER_TRIGGER_NAME} and not tgisinternal`,
		);
		expect(Number(trg[0]?.n)).toBe(1);
	});
});
