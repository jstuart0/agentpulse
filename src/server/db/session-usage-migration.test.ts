/**
 * Migration 0023 (AGEN-164): session_usage, session_usage_runs, supervisors.codex_rate_limits and the
 * managed_sessions provider-thread index, on both dialects. The journal entry is next and newer than every
 * earlier one (Drizzle skips a migration whose `when` is not newer), and the legacy SQLite init builds the
 * same tables the Drizzle migration does.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./__test_db.js";

const { getDb, initializeDatabase } = await import("./client.js");
const { executeRows } = await import("./sql-helpers.js");
const { SESSION_USAGE_DDL_SQLITE } = await import("./session-usage-ddl.js");
const { sql } = await import("drizzle-orm");

const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-session-usage-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const TAG = "0023_session_usage";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: 0023 is next, newer than every earlier entry, and has its file and snapshot`, () => {
			const journal = JSON.parse(
				readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
			) as Journal;
			const entry = journal.entries.find((e) => e.tag === TAG);
			expect(entry?.idx).toBe(23);
			const earlier = journal.entries.filter((e) => e.idx < 23);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry?.when ?? 0);
			expect(existsSync(join(ROOT, dialect, `${TAG}.sql`))).toBe(true);
			expect(existsSync(join(ROOT, dialect, "meta/0023_snapshot.json"))).toBe(true);
			expect(journal.entries.filter((e) => e.tag.startsWith("0023_"))).toHaveLength(1);
		});
		test(`${dialect}: the SQL creates both tables with cascades and uses IF NOT EXISTS for the index`, () => {
			const text = readFileSync(join(ROOT, dialect, `${TAG}.sql`), "utf8");
			expect(text).toMatch(/CREATE TABLE [`"]session_usage[`"]/);
			expect(text).toMatch(/CREATE TABLE [`"]session_usage_runs[`"]/);
			expect(text).toMatch(/ON DELETE cascade/);
			expect(text).toMatch(/codex_rate_limits/);
			expect(text).toMatch(
				/CREATE INDEX IF NOT EXISTS [`"]idx_managed_sessions_provider_thread_id[`"]/,
			);
		});
	}
});

describe("SQLite: the Drizzle migration and the legacy init build the same tables", () => {
	function shape(db: Database, table: string) {
		return {
			columns: db
				.prepare(
					`SELECT name, type, "notnull" AS nn, pk FROM pragma_table_info('${table}') ORDER BY cid`,
				)
				.all(),
			indexes: db
				.prepare(
					`SELECT name, "unique" AS u FROM pragma_index_list('${table}') WHERE name NOT LIKE 'sqlite_%' ORDER BY name`,
				)
				.all(),
			fks: db
				.prepare(
					`SELECT "table" AS t, "from" AS f, on_delete AS d FROM pragma_foreign_key_list('${table}')`,
				)
				.all(),
		};
	}
	test("columns, primary keys, indexes and the cascade are identical", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, "born.db"));
		born.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });

		const legacy = new Database(join(TMP, "legacy.db"));
		legacy.exec(
			"PRAGMA foreign_keys = ON; CREATE TABLE sessions (session_id TEXT PRIMARY KEY); CREATE TABLE managed_sessions (provider_thread_id TEXT);",
		);
		for (const statement of SESSION_USAGE_DDL_SQLITE) legacy.exec(statement);
		for (const statement of SESSION_USAGE_DDL_SQLITE) legacy.exec(statement);

		for (const table of ["session_usage", "session_usage_runs"]) {
			const a = shape(born, table);
			expect(shape(legacy, table)).toEqual(a);
			expect(a.fks).toEqual([{ t: "sessions", f: "session_id", d: "CASCADE" }]);
		}
		born.close();
		legacy.close();
	});
});

describe("the process database has the tables, on whichever dialect it runs", () => {
	test("both tables, the rate-limit column and the index exist", async () => {
		await initializeDatabase();
		const db = getDb();
		await executeRows(db, sql`SELECT count(*) AS n FROM session_usage`);
		await executeRows(db, sql`SELECT count(*) AS n FROM session_usage_runs`);
		await executeRows(db, sql`SELECT codex_rate_limits FROM supervisors LIMIT 1`);
		const idx = await executeRows<{ n: number | string }>(
			db,
			sql`SELECT count(*) AS n FROM ${sql.raw(
				process.env.AGENTPULSE_TEST_BACKEND === "postgres"
					? "pg_indexes WHERE indexname = 'idx_managed_sessions_provider_thread_id'"
					: "sqlite_master WHERE name = 'idx_managed_sessions_provider_thread_id'",
			)}`,
		);
		expect(Number(idx[0]?.n)).toBe(1);
	});
});
