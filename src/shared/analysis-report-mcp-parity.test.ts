/** The MCP package's vendored analysis types equal the shared contract (AGEN-165): statuses, exclusions and the meta/list/tombstone key sets. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ANALYSIS_ERROR_CODES,
	ANALYSIS_PURGE_REASONS,
	ANALYSIS_RUN_STATUSES,
	ANALYSIS_SESSION_EXCLUSIONS,
} from "./analysis-report.js";

const mcp = readFileSync(
	join(import.meta.dir, "../../packages/agentpulse-mcp/src/types.ts"),
	"utf8",
);
const shared = readFileSync(join(import.meta.dir, "analysis-report.ts"), "utf8");

function listOf(source: string, name: string): string[] {
	const m = source.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const`));
	if (!m) throw new Error(`${name} not found`);
	return [...(m[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "");
}

/** The member names of one exported interface, one level deep. */
function keysOf(source: string, name: string): string[] {
	const m = source.match(new RegExp(`export interface ${name}[^{]*\\{([\\s\\S]*?)\\n\\}`));
	if (!m) throw new Error(`${name} not found`);
	const keys: string[] = [];
	let depth = 0;
	for (const line of (m[1] ?? "").split("\n")) {
		const t = line.trim();
		if (depth === 0) {
			const k = t.match(/^(\w+)\??:/);
			if (k?.[1]) keys.push(k[1]);
		}
		depth += (t.match(/[{[]/g) ?? []).length - (t.match(/[}\]]/g) ?? []).length;
	}
	return keys.sort();
}

describe("analysis report contract: MCP copy equals shared", () => {
	test("run statuses and session exclusions", () => {
		expect(listOf(mcp, "ANALYSIS_RUN_STATUSES")).toEqual([...ANALYSIS_RUN_STATUSES]);
		expect(listOf(mcp, "ANALYSIS_SESSION_EXCLUSIONS")).toEqual([...ANALYSIS_SESSION_EXCLUSIONS]);
	});

	test("error codes and purge reasons are the same sets", () => {
		expect(new Set(listOf(mcp, "ANALYSIS_ERROR_CODES"))).toEqual(new Set(ANALYSIS_ERROR_CODES));
		expect(new Set(listOf(mcp, "ANALYSIS_PURGE_REASONS"))).toEqual(new Set(ANALYSIS_PURGE_REASONS));
		expect(ANALYSIS_ERROR_CODES.length).toBeGreaterThan(10);
	});

	test("meta, list item and tombstone carry the same keys", () => {
		for (const name of ["AnalysisRunMeta", "AnalysisRunListItem", "AnalysisRunTombstone"]) {
			const a = keysOf(shared, name);
			expect(a.length).toBeGreaterThan(5);
			expect(keysOf(mcp, name)).toEqual(a);
		}
	});

	test("meta carries counts and codes only: no text-bearing key", () => {
		const keys = keysOf(shared, "AnalysisRunMeta");
		for (const banned of ["report", "scope", "coverage", "provenance", "label", "machine"]) {
			expect(keys).not.toContain(banned);
		}
	});
});
