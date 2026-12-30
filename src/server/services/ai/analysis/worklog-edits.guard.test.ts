/**
 * Drift guard for saved work-log edits (AGEN-166): a new writer of the two tables, a new way to purge a run, or a
 * second read of the text would each let an edit outlive what it belongs to.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SERVER = join(import.meta.dir, "..", "..", "..");
const EDITS = "services/ai/analysis/worklog-edits.ts";
const STORE = "services/ai/analysis/runs-store.ts";
const RETENTION = "services/ai/analysis/runs-retention.ts";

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

interface Source {
	rel: string;
	text: string;
}

/** Production source under `services/` and `routes/`, comments removed. */
const sources: Source[] = ["services", "routes"]
	.flatMap((root) => walk(join(SERVER, root)))
	.map((file) => ({ rel: file.slice(SERVER.length + 1), text: strip(readFileSync(file, "utf8")) }))
	.filter((s) => !s.rel.endsWith(".test.ts") && !s.rel.startsWith("test-utils/"));

const naming = (files: Source[], pattern: RegExp) =>
	files
		.filter((f) => pattern.test(f.text))
		.map((f) => f.rel)
		.sort();

/** `purgedAt:` values that only carry an existing one: a column, another row's value, or a type. */
const PURGED_AT_READ = /^(aiAnalysisRuns\.|row\.|run\.|r\.|string\b|unknown\b)/;
const purgedAtWrites = (files: Source[]) =>
	files.flatMap((f) =>
		[...f.text.matchAll(/\bpurgedAt:\s*([^,;}\n]+)/g)]
			.filter((m) => !PURGED_AT_READ.test(m[1] as string))
			.map(() => f.rel),
	);

const writersOf = (files: Source[], table: string) =>
	naming(files, new RegExp(`\\.(insert|update|delete)\\(\\s*${table}\\b`));

describe("work-log edits stay in their lane", () => {
	test("population floor: the three files that may name the edits table", () => {
		const named = naming(sources, /\banalysisWorklogEdits\b/);
		expect(named).toEqual([RETENTION, STORE, EDITS].sort());
		expect(named.length).toBeGreaterThanOrEqual(3);
		expect(naming(sources, /\banalysisWorklogStanding\b/)).toEqual([EDITS]);
		expect(writersOf(sources, "analysisWorklogStanding")).toEqual([EDITS]);
		expect(naming(sources, /analysis_worklog_(edits|standing)/)).toEqual([]);
	});

	test("a run's content is purged in two places only", () => {
		expect(purgedAtWrites(sources)).toEqual([STORE, STORE]);
	});

	test("one module moves the version counter", () => {
		expect(naming(sources, /\blastEditVersion\b|last_edit_version/)).toEqual([EDITS]);
	});

	test("the text is selected in one place", () => {
		const reads = sources.flatMap((f) =>
			[...f.text.matchAll(/\banalysisWorklogEdits\.body\b/g)].map(() => f.rel),
		);
		expect(reads).toEqual([EDITS]);
		const text = sources.find((s) => s.rel === EDITS)?.text ?? "";
		const fn = text.slice(text.indexOf("function readVisibleEdit("));
		expect(fn).toContain("analysisWorklogEdits.body");
		expect(fn).toContain("NOT ${hiddenExpression}");
		// A bare select would carry the text too.
		expect(text).not.toMatch(/\.select\(\s*\)/);
	});

	test("the guard can fail: planted violations are seen", () => {
		const planted: Source[] = [
			...sources,
			{
				rel: "services/planted.ts",
				text: strip(
					"await db.delete(analysisWorklogStanding);\nawait db.update(aiAnalysisRuns).set({ purgedAt: new Date().toISOString() });\n// analysisWorklogEdits in a comment\n",
				),
			},
		];
		expect(writersOf(planted, "analysisWorklogStanding")).toContain("services/planted.ts");
		expect(purgedAtWrites(planted)).toContain("services/planted.ts");
		expect(naming(planted, /\banalysisWorklogEdits\b/)).not.toContain("services/planted.ts");
	});
});
