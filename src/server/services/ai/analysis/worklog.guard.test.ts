/**
 * Structural guards for the work log (AGEN-166): the log reads and writes through the report pipeline only (one model
 * call site, in the executor), and one module writes the settings table.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SERVER = join(import.meta.dir, "..", "..", "..");
const strip = (text: string) =>
	text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

const WORKLOG_FILES = [
	"services/ai/analysis/worklog.ts",
	"services/ai/analysis/worklog-render.ts",
	"services/ai/analysis/worklog-edits.ts",
	"services/ai/analysis/worklog-error.ts",
	"services/ai/analysis/worklog-scheduler.ts",
	"routes/ai-worklog.ts",
];

/** Files, by relative path, whose comment-stripped text matches. */
function filesMatching(pattern: RegExp, roots: string[]): string[] {
	const hits: string[] = [];
	for (const root of roots) {
		for (const file of walk(join(SERVER, root))) {
			const rel = file.slice(SERVER.length + 1);
			if (/\.test\.ts$/.test(rel) || rel.startsWith("test-utils/") || rel.startsWith("db/"))
				continue;
			if (pattern.test(strip(readFileSync(file, "utf8")))) hits.push(rel);
		}
	}
	return hits.sort();
}

describe("work log structure", () => {
	test("population floor: the work log files exist", () => {
		for (const rel of WORKLOG_FILES) {
			expect(readFileSync(join(SERVER, rel), "utf8").length).toBeGreaterThan(100);
		}
		expect(WORKLOG_FILES.length).toBeGreaterThanOrEqual(3);
	});

	test("no work log file makes a network or model call", () => {
		for (const rel of WORKLOG_FILES) {
			const text = strip(readFileSync(join(SERVER, rel), "utf8"));
			expect(text).not.toMatch(/\bfetch\s*\(/);
			expect(text).not.toMatch(/\bllmFetch\s*\(/);
			expect(text).not.toMatch(/\.complete\s*\(/);
		}
	});

	test("the guard can fail: a planted call is seen", () => {
		const planted = strip("const r = await fetch(url);\n// fetch( in a comment\n");
		expect(planted).toMatch(/\bfetch\s*\(/);
		expect(strip("// fetch(url)\n/* llmFetch( */")).not.toMatch(/fetch\s*\(/);
	});

	test("one module writes the settings table, and the zone table has two writers", () => {
		expect(filesMatching(/\banalysisWorklogSettings\b/, ["services", "routes"])).toEqual([
			"services/ai/analysis/runs-retention.ts",
			"services/ai/analysis/worklog-scheduler.ts",
			"services/ai/analysis/worklog.ts",
		]);
		const writers = filesMatching(/\.(insert|update|delete)\(\s*analysisWorklogSettings\b/, [
			"services",
			"routes",
		]);
		expect(writers).toEqual([
			"services/ai/analysis/runs-retention.ts",
			"services/ai/analysis/worklog.ts",
		]);
	});
});
