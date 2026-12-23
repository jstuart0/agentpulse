/**
 * Migration 0023 (AGEN-163): transcript_cursors on both dialects. The journal entry follows 0022 and is newer
 * than every earlier one (Drizzle skips a migration whose `when` is not newer), the SQL makes the table with
 * its cascade and its state CHECK, the legacy SQLite init builds the same table, and the ledger covers it.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import "./__test_db.js";
import { describePostgresOnly, describeSqliteOnly } from "../test-utils/backend.js";

const { getDb, initializeDatabase } = await import("./client.js");
const { executeRows } = await import("./sql-helpers.js");
const { TRANSCRIPT_CURSORS_DDL_SQLITE } = await import("./transcript-cursors-ddl.js");

const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-transcript-cursors-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const TAG = "0023_transcript_cursors";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: 0023 follows 0022, is newer than every earlier entry, and has its file and snapshot`, () => {
			const journal = JSON.parse(
				readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
			) as Journal;
			const entry = journal.entries.find((e) => e.tag === TAG);
			expect(entry?.idx).toBe(23);
			const earlier = journal.entries.filter((e) => e.idx < 23);
			expect(earlier.length).toBe(23);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry?.when ?? 0);
			expect(existsSync(join(ROOT, dialect, `${TAG}.sql`))).toBe(true);
			expect(existsSync(join(ROOT, dialect, "meta/0023_snapshot.json"))).toBe(true);
			expect(journal.entries.filter((e) => e.tag.startsWith("0023_"))).toHaveLength(1);
		});

		test(`${dialect}: the SQL creates the table with its cascade and the same state CHECK`, () => {
			const sqlText = readFileSync(join(ROOT, dialect, `${TAG}.sql`), "utf8");
			expect(sqlText).toMatch(/CREATE TABLE [`"]transcript_cursors[`"]/);
			expect(sqlText).toMatch(/REFERENCES [`"](?:public[`"]\.[`"])?sessions[`"]/);
			expect(sqlText).toMatch(/ON DELETE cascade/);
			expect(sqlText).toContain("IN ('ok','excluded','rejected')");
			for (const column of [
				"byte_offset",
				"file_dev",
				"file_ino",
				"head_hash",
				"head_len",
				"skipping",
				"state",
				"reject_reason",
				"updated_at",
			]) {
				expect(sqlText).toContain(column);
			}
		});
	}
});

describeSqliteOnly("SQLite: the Drizzle migration and the legacy init build the same table", () => {
	function shape(db: Database) {
		const columns = db
			.prepare(
				"SELECT name, type, \"notnull\" AS nn, dflt_value AS dflt FROM pragma_table_info('transcript_cursors') ORDER BY cid",
			)
			.all() as Array<Record<string, unknown>>;
		const fks = db
			.prepare(
				'SELECT "table" AS t, "from" AS f, on_delete AS d FROM pragma_foreign_key_list(\'transcript_cursors\')',
			)
			.all();
		return { columns, fks };
	}

	test("columns, the cascade (PRAGMA foreign_key_list) and the CHECK are identical, and the cascade works", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, "born.db"));
		born.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });

		const legacy = new Database(join(TMP, "legacy.db"));
		legacy.exec("PRAGMA foreign_keys = ON; CREATE TABLE sessions (session_id TEXT PRIMARY KEY);");
		for (const statement of TRANSCRIPT_CURSORS_DDL_SQLITE) legacy.exec(statement);
		for (const statement of TRANSCRIPT_CURSORS_DDL_SQLITE) legacy.exec(statement);

		const a = shape(born);
		const b = shape(legacy);
		const norm = (rows: Array<Record<string, unknown>>) =>
			rows.map((r) => ({
				...r,
				dflt: r.dflt === "false" ? "0" : r.dflt === "true" ? "1" : r.dflt,
			}));
		expect(norm(b.columns)).toEqual(norm(a.columns));
		expect(b.fks).toEqual(a.fks);
		expect(a.fks).toEqual([{ t: "sessions", f: "session_id", d: "CASCADE" }]);

		for (const db of [born, legacy]) {
			expect(() =>
				db.exec(
					"INSERT INTO transcript_cursors (session_id, state, updated_at) VALUES ('nope', 'bogus', 'x')",
				),
			).toThrow();
		}

		born.exec(
			"INSERT INTO sessions (id, session_id, agent_type) VALUES ('sid', 's', 'claude_code')",
		);
		born.exec("INSERT INTO transcript_cursors (session_id, updated_at) VALUES ('s', 'x')");
		born.exec("DELETE FROM sessions WHERE session_id = 's'");
		expect(born.prepare("SELECT count(*) AS n FROM transcript_cursors").get()).toEqual({ n: 0 });
		born.close();
		legacy.close();
	});

	test("the ledger verifies a legacy-built database through 0023 and names the table's effects", async () => {
		const { MIGRATIONS_DIR, legacyBuiltDb } = await import("../test-utils/ledger-fixtures.js");
		const { migrationEffects, reconcileSqliteMigrationLedger } = await import(
			"./sqlite-migration-ledger.js"
		);
		const effects = migrationEffects(MIGRATIONS_DIR).entries.find((e) => e.tag === TAG);
		expect(effects?.effects.some((e) => e.key === "table:transcript_cursors")).toBe(true);
		const db = await legacyBuiltDb();
		try {
			const report = reconcileSqliteMigrationLedger(db, MIGRATIONS_DIR, "legacy");
			expect(report.verifiedThrough).toBe(TAG);
			expect(report.problem).toBeUndefined();
		} finally {
			db.close();
		}
	});
});

describe("the process database has the table, on whichever dialect it runs", () => {
	test("it exists and can be read", async () => {
		await initializeDatabase();
		const rows = await executeRows<{ n: number }>(
			getDb(),
			sql`select count(*) as n from transcript_cursors`,
		);
		expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(0);
	});
});

describePostgresOnly("Postgres: the table matches the migration", () => {
	test("the CHECK and the cascade are present", async () => {
		await initializeDatabase();
		const rows = await executeRows<{ contype: string; confdeltype: string }>(
			getDb(),
			sql`select contype, confdeltype from pg_constraint where conrelid = 'transcript_cursors'::regclass and contype in ('c', 'f') order by contype`,
		);
		expect(rows.map((r) => r.contype)).toEqual(["c", "f"]);
		expect(rows.find((r) => r.contype === "f")?.confdeltype).toBe("c");
	});
});
