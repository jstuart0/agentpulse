/**
 * Migration 0024 (AGEN-163): transcript_cursors on both dialects. The journal entry follows 0023 and is newer
 * than every earlier one (Drizzle skips a migration whose `when` is not newer), the SQL makes the table with
 * its cascade and its state CHECK, the legacy SQLite init builds the same table, and the ledger covers it.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const TAG = "0024_transcript_cursors";
type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: 0024 follows 0023, is newer than every earlier entry, and has its file and snapshot`, () => {
			const journal = JSON.parse(
				readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
			) as Journal;
			const entry = journal.entries.find((e) => e.tag === TAG);
			expect(entry?.idx).toBe(24);
			const earlier = journal.entries.filter((e) => e.idx < 24);
			expect(earlier.length).toBe(24);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry?.when ?? 0);
			expect(existsSync(join(ROOT, dialect, `${TAG}.sql`))).toBe(true);
			expect(existsSync(join(ROOT, dialect, "meta/0024_snapshot.json"))).toBe(true);
			expect(journal.entries.filter((e) => e.tag.startsWith("0024_"))).toHaveLength(1);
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

	test("the ledger verifies a legacy-built database through the newest entry and names the table's effects", async () => {
		const { MIGRATIONS_DIR, legacyBuiltDb } = await import("../test-utils/ledger-fixtures.js");
		const { migrationEffects, reconcileSqliteMigrationLedger } = await import(
			"./sqlite-migration-ledger.js"
		);
		const effects = migrationEffects(MIGRATIONS_DIR).entries.find((e) => e.tag === TAG);
		expect(effects?.effects.some((e) => e.key === "table:transcript_cursors")).toBe(true);
		const NEWEST_TAG = JSON.parse(
			readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"),
		).entries.at(-1).tag as string;
		const db = await legacyBuiltDb();
		try {
			const report = reconcileSqliteMigrationLedger(db, MIGRATIONS_DIR, "legacy");
			expect(report.verifiedThrough).toBe(NEWEST_TAG);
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

/** A copy of a dialect's migrations folder whose journal stops after `lastTag` (an install that predates 0024). */
function folderThrough(dialect: "sqlite" | "postgres", lastTag: string): string {
	const dir = mkdtempSync(join(TMP, `through-${dialect}-`));
	cpSync(join(ROOT, dialect), dir, { recursive: true });
	const path = join(dir, "meta/_journal.json");
	const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ tag: string }> };
	const cut = journal.entries.findIndex((e) => e.tag === lastTag);
	expect(cut).toBeGreaterThan(0);
	journal.entries = journal.entries.slice(0, cut + 1);
	writeFileSync(path, JSON.stringify(journal));
	return dir;
}

describeSqliteOnly("SQLite: a database migrated through main's 0023 then gets 0024", () => {
	test("the table appears, earlier rows and the 0023 column stay", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = new Database(join(TMP, "upgrade.db"));
		db.exec("PRAGMA foreign_keys = ON;");
		migrate(drizzle(db), {
			migrationsFolder: folderThrough("sqlite", "0023_auth_session_cookie_secure"),
		});
		expect(
			db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'transcript_cursors'").get(),
		).toEqual({ n: 0 });
		db.exec(
			"INSERT INTO sessions (id, session_id, agent_type) VALUES ('sid', 's-up', 'claude_code')",
		);
		migrate(drizzle(db), { migrationsFolder: join(ROOT, "sqlite") });
		db.exec("INSERT INTO transcript_cursors (session_id, updated_at) VALUES ('s-up', 'x')");
		expect(db.prepare("SELECT session_id FROM sessions").all()).toEqual([{ session_id: "s-up" }]);
		const cols = (
			db.prepare("PRAGMA table_info(auth_sessions)").all() as Array<{ name: string }>
		).map((c) => c.name);
		expect(cols).toContain("cookie_secure");
		db.close();
	});
});

describePostgresOnly("Postgres: a database migrated through main's 0023 then gets 0024", () => {
	test("the table appears, earlier rows and the 0023 column stay", async () => {
		const { default: postgres } = await import("postgres");
		const { drizzle } = await import("drizzle-orm/postgres-js");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const base = process.env.AGENTPULSE_TEST_PG_URL ?? process.env.DATABASE_URL ?? "";
		expect(base).not.toBe("");
		const admin = postgres(base, { max: 1 });
		const name = `ap_upgrade_${process.pid}_${Date.now()}`;
		await admin.unsafe(`CREATE DATABASE ${name}`);
		const url = new URL(base);
		url.pathname = `/${name}`;
		const client = postgres(url.toString(), { max: 1 });
		try {
			const db = drizzle(client);
			await migrate(db, {
				migrationsFolder: folderThrough("postgres", "0023_auth_session_cookie_secure"),
			});
			const before = await client`select to_regclass('transcript_cursors') as t`;
			expect(before[0]?.t).toBeNull();
			await client`insert into sessions (id, session_id, agent_type) values ('sid', 's-up', 'claude_code')`;
			await migrate(db, { migrationsFolder: join(ROOT, "postgres") });
			await client`insert into transcript_cursors (session_id, updated_at) values ('s-up', 'x')`;
			const rows = await client`select session_id from sessions`;
			expect(rows.map((r) => r.session_id)).toEqual(["s-up"]);
			const cols =
				await client`select column_name from information_schema.columns where table_name = 'auth_sessions'`;
			expect(cols.map((c) => c.column_name)).toContain("cookie_secure");
		} finally {
			await client.end();
			await admin.unsafe(`DROP DATABASE ${name}`);
			await admin.end();
		}
	});
});
