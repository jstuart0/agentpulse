import "./__test_db.js";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { sqliteByteLength } from "./sql-helpers.js";

const text = (version: string) =>
	new SQLiteSyncDialect().sqlToQuery(sqliteByteLength(sql.raw("c"), version)).sql;

describe("a stored value's size in bytes on SQLite", () => {
	test("uses octet_length from 3.43", () => {
		for (const version of ["3.43.0", "3.51.0", "4.0.0"])
			expect(text(version)).toBe("octet_length(c)");
	});

	test("measures the value as a blob before 3.43", () => {
		for (const version of ["3.42.0", "3.39.5", "2.9.0"]) {
			expect(text(version)).toBe("length(CAST(c AS BLOB))");
		}
	});

	test("both forms count bytes, not characters", () => {
		const db = new Database(":memory:");
		for (const version of ["3.42.0", "3.43.0"]) {
			const expression = text(version).replace("(c", "('h\u00e9\u20ac'");
			expect(db.query(`SELECT ${expression} AS n`).get()).toEqual({ n: 6 });
		}
		db.close();
	});
});
