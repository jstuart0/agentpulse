/**
 * Structural guard (AGEN-163, D1): a session's `transcriptPath` is text a hook sender chose, so the one place on
 * the server that turns it into an open file is the path judge, `transcript-path.ts`. A production file under
 * `src/` that takes a VALUE import from `node:fs*` and also mentions the path is a reader; a type-only import
 * does not count. The set of readers must be exactly the judge.
 *
 * Tests, test utilities and the schema layer are excluded.
 */
import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const PATH_MENTION = /transcriptPath|transcript_path/;
const EXPECTED = ["src/server/services/transcript-path.ts"];

/** A value import: not `import type`, from `node:fs`, `node:fs/promises` or the bare `fs` names. */
function hasFsValueImport(source: string): boolean {
	const importRe = /^\s*import\s+(?!type\b)([^;]*?)\s+from\s+["'](?:node:)?fs(?:\/promises)?["']/gm;
	for (const match of source.matchAll(importRe)) {
		const clause = match[1];
		// `import { type A, type B } from "node:fs"` imports no value.
		const named = clause.match(/^\{([^}]*)\}$/);
		if (named) {
			const names = named[1]
				.split(",")
				.map((n) => n.trim())
				.filter(Boolean);
			if (names.every((n) => n.startsWith("type "))) continue;
		}
		return true;
	}
	return /\bimport\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/.test(source);
}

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

describe("transcript path readers", () => {
	test("outside the judge no production file both reads files and names the path", async () => {
		const found = new Map<string, string>();
		for await (const file of walk(join(ROOT, "src"))) {
			const rel = relative(ROOT, file);
			if (isProduction(rel)) found.set(rel, await readFile(file, "utf8"));
		}
		expect(found.size).toBeGreaterThan(200); // a population floor: the walk saw the tree
		const readers = [...found.entries()]
			.filter(([, source]) => hasFsValueImport(source) && PATH_MENTION.test(source))
			.map(([rel]) => rel)
			.sort();
		expect(readers).toEqual(EXPECTED);
	});

	test("a planted value import is seen: namespace, named, default and dynamic forms", () => {
		expect(hasFsValueImport(`import { readFileSync } from "node:fs";`)).toBe(true);
		expect(hasFsValueImport(`import * as fs from "node:fs/promises";`)).toBe(true);
		expect(hasFsValueImport(`import fs from "fs";`)).toBe(true);
		expect(hasFsValueImport(`const m = await import("node:fs/promises");`)).toBe(true);
		expect(hasFsValueImport(`import { type Stats, readFileSync } from "node:fs";`)).toBe(true);
	});

	test("a type-only import is ignored", () => {
		expect(hasFsValueImport(`import type { Stats } from "node:fs";`)).toBe(false);
		expect(hasFsValueImport(`import { type Stats } from "node:fs";`)).toBe(false);
		expect(hasFsValueImport(`import { join } from "node:path";`)).toBe(false);
	});
});
