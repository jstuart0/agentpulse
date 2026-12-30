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

	test("the cap lock id differs from every other advisory lock id declared in the server source", () => {
		// Derived from source, not listed: every numeric `...LOCK_ID`/`lockId`/`LOCK_NAMESPACE` constant.
		const DECLARATION =
			/\b(\w*(?:LOCK_ID|LOCK_NAMESPACE|lockId))\s*=\s*(0x[0-9a-fA-F_]+|\d[\d_]*)\b/g;
		const declared: Array<{ name: string; value: number; file: string }> = [];
		for (const file of new Glob("server/**/*.ts").scanSync({ cwd: SRC, absolute: true })) {
			if (/\.test\.ts$/.test(file)) continue;
			const text = readFileSync(file, "utf8");
			for (const m of text.matchAll(DECLARATION)) {
				declared.push({
					name: m[1] as string,
					value: Number((m[2] as string).replaceAll("_", "")),
					file: relative(SRC, file),
				});
			}
		}
		const names = declared.map((d) => d.name);
		// Population floor and named members (the scan can't silently find nothing).
		expect(declared.length).toBeGreaterThanOrEqual(5);
		for (const name of [
			"PG_ADVISORY_LOCK_ID",
			"PG_RETENTION_LOCK_ID",
			"UI_LAYOUT_CAP_LOCK_ID",
			"lockId",
			"FORK_TOOL_DETAIL_LOCK_NAMESPACE",
		]) {
			expect(names).toContain(name);
		}
		// The imported constants are what the scan read.
		const byName = new Map(declared.map((d) => [d.name, d.value]));
		expect(byName.get("PG_ADVISORY_LOCK_ID")).toBe(PG_ADVISORY_LOCK_ID);
		expect(byName.get("PG_RETENTION_LOCK_ID")).toBe(PG_RETENTION_LOCK_ID);
		expect(byName.get("UI_LAYOUT_CAP_LOCK_ID")).toBe(UI_LAYOUT_CAP_LOCK_ID);
		const values = declared.map((d) => d.value);
		expect(values.length).toBe(new Set(values).size);
	});
});
