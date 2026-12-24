/**
 * `isAiActive()` is async: an unawaited call is a truthy Promise, so a closed kill switch would read as open.
 * Every call outside tests is awaited (a bare reference handed to a caller that awaits it is not a call).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { ROOT, SERVER, walk } from "../../test-utils/llm-call-sites.js";

interface Site {
	file: string;
	awaited: boolean;
}

function callSites(rel: string, source: string): Site[] {
	const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
	const sites: Site[] = [];
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "isAiActive"
		) {
			let parent: ts.Node = node.parent;
			while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
			sites.push({ file: rel, awaited: ts.isAwaitExpression(parent) });
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return sites;
}

async function allSites(): Promise<Site[]> {
	const out: Site[] = [];
	for await (const file of walk(SERVER)) {
		const rel = relative(ROOT, file);
		if (/\.test\.ts$/.test(rel) || rel.includes("/test-utils/")) continue;
		out.push(...callSites(rel, readFileSync(file, "utf8")));
	}
	return out;
}

describe("the kill switch is always awaited", () => {
	test("every isAiActive() call outside tests is awaited", async () => {
		const sites = await allSites();
		expect(sites.filter((s) => !s.awaited)).toEqual([]);
		expect(sites.length).toBeGreaterThanOrEqual(10);
		expect(sites.some((s) => s.file === "src/server/services/ai/analysis/executor.ts")).toBe(true);
	});

	test("planted: an unawaited call is found, an awaited one is not", () => {
		const bad = callSites("x.ts", "async function f() { if (!isAiActive()) return; }");
		expect(bad).toEqual([{ file: "x.ts", awaited: false }]);
		const good = callSites("x.ts", "async function f() { if (!(await isAiActive())) return; }");
		expect(good).toEqual([{ file: "x.ts", awaited: true }]);
	});
});
