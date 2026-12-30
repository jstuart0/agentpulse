/** Migration "ui_layout_reports" (AGEN-188): both dialects and the legacy SQLite init agree. Found by tag. */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./__test_db.js";

const { UI_LAYOUT_DDL_SQLITE } = await import("./ui-layout-ddl.js");

const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-ui-layout-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

describe("the journal and the files, on both dialects", () => {
	for (const dialect of ["sqlite", "postgres"] as const) {
		test(`${dialect}: the entry is newer than every earlier one and adds both tables`, () => {
			const journal = JSON.parse(
				readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
			) as Journal;
			const entry = journal.entries.find((e) => e.tag.endsWith("_ui_layout_reports"));
			expect(entry).toBeDefined();
			if (!entry) return;
			const earlier = journal.entries.filter((e) => e.idx < entry.idx);
			expect(earlier.length).toBe(entry.idx);
			expect(Math.max(...earlier.map((e) => e.when))).toBeLessThan(entry.when);
			expect(existsSync(join(ROOT, dialect, `meta/${entry.tag.slice(0, 4)}_snapshot.json`))).toBe(
				true,
			);
			const text = readFileSync(join(ROOT, dialect, `${entry.tag}.sql`), "utf8");
			for (const needle of [
				"ui_layout_reports",
				"ui_layout_counters",
				"idx_ui_layout_reports_reported_at",
				"ck_ui_layout_reports_layout",
				"ck_ui_layout_reports_session_list",
				"session_list",
			]) {
				expect(text, needle).toContain(needle);
			}
		});
	}
});

describe("SQLite: Drizzle migrate and the legacy init agree", () => {
	test("columns, indexes and the layout CHECK", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const born = new Database(join(TMP, `born-${crypto.randomUUID()}.db`));
		migrate(drizzle(born), { migrationsFolder: join(ROOT, "sqlite") });
		const legacy = new Database(join(TMP, `legacy-${crypto.randomUUID()}.db`));
		for (const statement of UI_LAYOUT_DDL_SQLITE) legacy.exec(statement);
		const shape = (db: Database, t: string) => ({
			columns: db
				.prepare(
					`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk FROM pragma_table_info('${t}') ORDER BY cid`,
				)
				.all(),
			indexes: db
				.prepare(`SELECT name FROM pragma_index_list('${t}') WHERE origin = 'c' ORDER BY name`)
				.all(),
		});
		for (const t of ["ui_layout_reports", "ui_layout_counters"]) {
			expect(shape(legacy, t)).toEqual(shape(born, t));
		}
		for (const db of [born, legacy]) {
			expect(() =>
				db.exec("INSERT INTO ui_layout_reports VALUES ('x','sideways','2033-01-01T00:00:00.000Z')"),
			).toThrow();
			expect(() =>
				db.exec(
					"INSERT INTO ui_layout_reports VALUES ('x','current','2033-01-01T00:00:00.000Z','grid')",
				),
			).toThrow();
			db.exec(
				"INSERT INTO ui_layout_reports VALUES ('x','classic','2033-01-01T00:00:00.000Z',NULL)",
			);
			db.exec(
				"INSERT INTO ui_layout_reports VALUES ('y','current','2033-01-01T00:00:00.000Z','tree')",
			);
		}
	});
});
