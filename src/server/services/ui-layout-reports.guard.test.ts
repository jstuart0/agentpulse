/** Only services/ui-layout-reports.ts names the layout tables (AGEN-188); the lock id is its own. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Glob } from "bun";
import { PG_ADVISORY_LOCK_ID } from "../db/admin-lock.js";
import { PG_RETENTION_LOCK_ID } from "./retention-service.js";
import { UI_LAYOUT_CAP_LOCK_ID } from "./ui-layout-reports.js";

const SRC = resolve(import.meta.dir, "../..");
const NAMES = /\b(ui_layout_reports|ui_layout_counters|uiLayoutReports|uiLayoutCounters)\b/;
// The schema files define the tables; the service is the one reader and writer; the DDL, migration tests and
// the ledger/required-table lists name them to prove they exist.
const ALLOWED = [
	/server\/services\/ui-layout-reports\.ts$/,
	/server\/db\/schema\//,
	/server\/db\/ui-layout-ddl\.ts$/,
	/\.test\.tsx?$/,
];

describe("layout tables", () => {
	test("only the service (and the schema, DDL and tests) names them", () => {
		const offenders: string[] = [];
		let scanned = 0;
		for (const file of new Glob("**/*.{ts,tsx}").scanSync({ cwd: SRC, absolute: true })) {
			scanned++;
			const rel = relative(resolve(SRC, ".."), file);
			if (ALLOWED.some((re) => re.test(rel))) continue;
			if (NAMES.test(readFileSync(file, "utf8"))) offenders.push(rel);
		}
		expect(scanned).toBeGreaterThan(500);
		expect(offenders).toEqual([]);
		// Positive control: the service itself does name them.
		expect(
			NAMES.test(readFileSync(join(SRC, "server/services/ui-layout-reports.ts"), "utf8")),
		).toBe(true);
	});

	test("the cap lock id differs from every other advisory lock id", () => {
		const others = [PG_ADVISORY_LOCK_ID, PG_RETENTION_LOCK_ID, 0xa9e1a917];
		expect(others).not.toContain(UI_LAYOUT_CAP_LOCK_ID);
		expect(new Set(others).size).toBe(others.length);
	});
});
