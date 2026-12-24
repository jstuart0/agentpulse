/**
 * Only `consent.ts` (and the database layer) may name the analysis-consents table (AGEN-165, D2): every other
 * reader goes through `validConsentCondition`, `getConsentStates` or `listConsentedSessions`.
 * Scope is `src/` and `packages/`; tests, test utilities and `src/server/db/` are excluded.
 */
import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../../../../..");
const TABLE_ACCESS = /\banalysisConsents\b|\banalysis_consents\b/;
const EXPECTED = ["src/server/services/ai/analysis/consent.ts"];

async function* walk(dir: string): AsyncGenerator<string> {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) yield* walk(full);
		else if (/\.(ts|tsx)$/.test(entry.name)) yield full;
	}
}

function isProduction(rel: string): boolean {
	if (/\.test\.tsx?$/.test(rel)) return false;
	if (rel.startsWith("src/server/db/")) return false;
	if (rel.includes("/test-utils/")) return false;
	return true;
}

async function filesNamingTheTable(): Promise<string[]> {
	const found: string[] = [];
	for (const top of ["src", "packages"]) {
		for await (const file of walk(join(ROOT, top))) {
			const rel = relative(ROOT, file);
			if (!isProduction(rel)) continue;
			if (TABLE_ACCESS.test(await readFile(file, "utf8"))) found.push(rel);
		}
	}
	return found.sort();
}

describe("analysis consent readers", () => {
	test("outside the db layer only consent.ts names the table, and the scan finds it", async () => {
		const files = await filesNamingTheTable();
		expect(files.length).toBeGreaterThanOrEqual(1);
		expect(files).toEqual(EXPECTED);
	});

	test("the guard sees both spellings and ignores nothing it should catch (planted negative)", () => {
		expect(TABLE_ACCESS.test("SELECT 1 FROM analysis_consents")).toBe(true);
		expect(TABLE_ACCESS.test("db.select().from(analysisConsents)")).toBe(true);
		expect(TABLE_ACCESS.test("const analysisConsentsView = 1")).toBe(false);
		expect(isProduction("src/server/services/ai/analysis/other.ts")).toBe(true);
		expect(isProduction("src/server/db/schema/x.ts")).toBe(false);
	});
});
