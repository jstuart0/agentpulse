import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXCLUSIONS, checkVariantImportGraph } from "./check-variant-import-graph.js";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A small tree shaped like src/web, with the named modules and one seam; `files` override or add to it. */
function tree(files: Record<string, string> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "variant-graph-"));
	roots.push(root);
	const all: Record<string, string> = {
		[EXCLUSIONS.entry]: 'import "./seam.js";',
		"seam.tsx":
			'const L = () => import("./components/session-detail/current/CurrentSessionHeader.js");\nimport "./components/session-detail/classic/ClassicFilterRow.js";',
		[EXCLUSIONS.currentOnly]: 'import "./helper.js";',
		"components/session-detail/current/helper.ts": "export const a = 1;",
		[EXCLUSIONS.classicOnly]: "export const b = 1;",
		...files,
	};
	for (const [rel, text] of Object.entries(all)) {
		const p = join(root, rel);
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, text);
	}
	return root;
}
const rules = (root: string) => checkVariantImportGraph(root).violations.map((v) => v.rule);

describe("variant import graph", () => {
	test("the real tree is clean and both module sets are non-empty", () => {
		const real = checkVariantImportGraph(new URL("../src/web", import.meta.url).pathname);
		expect(real.violations).toEqual([]);
		expect(real.currentOnly).toBeGreaterThan(0);
		expect(real.classicOnly).toBeGreaterThan(0);
	});

	test("a well-formed fixture passes (positive control)", () => {
		expect(rules(tree())).toEqual([]);
	});

	test("a static import of a Current-only module from outside fails, and so does the first load", () => {
		const r = rules(
			tree({ "seam.tsx": 'import "./components/session-detail/current/CurrentSessionHeader.js";' }),
		);
		expect(r).toContain("current-static");
		expect(r).toContain("first-load");
	});

	test("a Current-only module importing a Classic-only one fails", () => {
		const r = rules(
			tree({
				"components/session-detail/current/helper.ts": 'import "../classic/ClassicFilterRow.js";',
			}),
		);
		expect(r).toContain("current-to-classic");
		expect(r).toContain("current-reach");
	});

	test("a type-only import is erased and not counted", () => {
		expect(
			rules(
				tree({
					"components/session-detail/current/helper.ts":
						'import type { b } from "../classic/ClassicFilterRow.js";',
				}),
			),
		).toEqual([]);
	});

	test("an empty layout set proves nothing and fails", () => {
		const root = mkdtempSync(join(tmpdir(), "variant-graph-"));
		roots.push(root);
		writeFileSync(join(root, "main.tsx"), "export {};");
		expect(rules(root)).toContain("non-empty");
	});
});
