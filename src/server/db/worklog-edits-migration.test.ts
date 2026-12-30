/**
 * Migration "analysis_worklog_edits" (AGEN-166): the two edit tables and the run's edit-version counter, on both
 * dialects and in the legacy SQLite init. Found by tag, not number (renumbered at merge).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import "./__test_db.js";

const { getDb, initializeDatabase } = await import("./client.js");
const { executeRows } = await import("./sql-helpers.js");
const { ANALYSIS_DDL_SQLITE, ANALYSIS_WORKLOG_DDL_SQLITE, ANALYSIS_WORKLOG_EDITS_DDL_SQLITE } =
	await import("./analysis-ddl.js");

const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-worklog-edits-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const TAG_SUFFIX = "_analysis_worklog_edits";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };
const LEGACY = [
	...ANALYSIS_DDL_SQLITE,
	...ANALYSIS_WORKLOG_DDL_SQLITE,
	...ANALYSIS_WORKLOG_EDITS_DDL_SQLITE,
];

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: the entry is newer than every earlier one and adds the tables, indexes and column`, () => {
			const journal = JSON.parse(
				readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
			) as Journal;
			const entry = journal.entries.find((e) => e.tag.endsWith(TAG_SUFFIX));
			expect(entry).toBeDefined();
			if (!entry) return;
			const earlier = journal.entries.filter((e) => e.idx < entry.idx);
			expect(earlier.length).toBe(entry.idx);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry.when);
			expect(earlier.some((e) => e.tag.endsWith("_analysis_worklog"))).toBe(true);
			expect(existsSync(join(ROOT, dialect, `meta/${entry.tag.slice(0, 4)}_snapshot.json`))).toBe(
				true,
			);
			const text = readFileSync(join(ROOT, dialect, `${entry.tag}.sql`), "utf8");
			for (const needle of [
				"analysis_worklog_edits",
				"analysis_worklog_standing",
				"last_edit_version",
				"uq_analysis_worklog_edits_run_version",
				"idx_analysis_worklog_standing_run",
			]) {
				expect(text, needle).toContain(needle);
			}
			expect(text).toMatch(/ON DELETE cascade/i);
		});
	}
});

describe("SQLite: Drizzle migrate and the legacy init agree", () => {
	async function bornAndLegacy() {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, `born-${crypto.randomUUID()}.db`));
		born.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });
		const legacy = new Database(join(TMP, `legacy-${crypto.randomUUID()}.db`));
		legacy.exec("PRAGMA foreign_keys = ON;");
		legacy.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY, owner_user_id TEXT);");
		for (const statement of LEGACY) legacy.exec(statement);
		return { born, legacy };
	}

	test("columns in order, indexes and cascading foreign keys", async () => {
		const { born, legacy } = await bornAndLegacy();
		const shape = (db: Database, t: string) => ({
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
					`SELECT "table" AS t, "from" AS f, "to" AS r, on_delete AS d FROM pragma_foreign_key_list('${t}')`,
				)
				.all(),
		});
		for (const t of ["analysis_worklog_edits", "analysis_worklog_standing"]) {
			expect(shape(legacy, t), t).toEqual(shape(born, t));
			expect(shape(born, t).fks, t).toEqual([
				{ t: "ai_analysis_runs", f: "run_id", r: "id", d: "CASCADE" },
			]);
		}
		const lastColumn = (db: Database) =>
			db
				.prepare(
					`SELECT name, type, "notnull" AS nn, dflt_value AS dflt FROM pragma_table_info('ai_analysis_runs') ORDER BY cid DESC LIMIT 1`,
				)
				.get();
		expect(lastColumn(born)).toEqual({
			name: "last_edit_version",
			type: "INTEGER",
			nn: 1,
			dflt: "0",
		});
		expect(lastColumn(legacy)).toEqual(lastColumn(born));
		born.close();
		legacy.close();
	});

	test("the legacy init is safe to run again", async () => {
		const { born, legacy } = await bornAndLegacy();
		for (const statement of LEGACY) {
			try {
				legacy.exec(statement);
			} catch (error) {
				expect(String(error)).toMatch(/duplicate column name/i);
			}
		}
		born.close();
		legacy.close();
	});
});

describe("the booted database", () => {
	test("defaults the counter, keeps a version unique per run and cascades a run delete", async () => {
		await initializeDatabase();
		const stamp = new Date().toISOString();
		const run = (id: string) =>
			executeRows(
				getDb(),
				sql`INSERT INTO ai_analysis_runs (id, subject, cap_date, time_from, time_to, created_at, updated_at) VALUES (${id}, 'wle', '2026-12-01', ${stamp}, ${stamp}, ${stamp}, ${stamp})`,
			);
		const edit = (id: string, runId: string, version: number) =>
			executeRows(
				getDb(),
				sql`INSERT INTO analysis_worklog_edits (id, run_id, version, body, created_at) VALUES (${id}, ${runId}, ${version}, 'x', ${stamp})`,
			);
		const count = async (table: "analysis_worklog_edits" | "analysis_worklog_standing") =>
			Number(
				(
					await executeRows<{ n: number }>(
						getDb(),
						sql.raw(`SELECT count(*) AS n FROM ${table} WHERE run_id LIKE 'wle-%'`),
					)
				)[0]?.n,
			);
		try {
			await run("wle-a");
			await run("wle-b");
			const [row] = await executeRows<{ last_edit_version: number }>(
				getDb(),
				sql`SELECT last_edit_version FROM ai_analysis_runs WHERE id = 'wle-a'`,
			);
			expect(Number(row?.last_edit_version)).toBe(0);
			await edit("e1", "wle-a", 1);
			await edit("e2", "wle-b", 1);
			await expect(edit("e3", "wle-a", 1)).rejects.toThrow();
			await expect(edit("e4", "wle-missing", 1)).rejects.toThrow();
			await executeRows(
				getDb(),
				sql`INSERT INTO analysis_worklog_standing (subject, worklog_date, run_id, edit_id, token, updated_at) VALUES ('wle', '2026-12-01', 'wle-a', 'e1', 't', ${stamp})`,
			);
			await executeRows(getDb(), sql`DELETE FROM ai_analysis_runs WHERE id = 'wle-a'`);
			expect(await count("analysis_worklog_standing")).toBe(0);
			expect(await count("analysis_worklog_edits")).toBe(1);
		} finally {
			await executeRows(getDb(), sql`DELETE FROM ai_analysis_runs WHERE id LIKE 'wle-%'`);
		}
	});
});
