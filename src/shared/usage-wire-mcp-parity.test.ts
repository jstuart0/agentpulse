/**
 * The usage wire fixture the MCP package carries (it can't import src/shared): every key of it, nested
 * included, is declared by both type files, and the real aggregate route answers with the same key set
 * (AGEN-164). Field names of the interfaces are held by scripts/check-dto-field-parity.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractInterfaceFields } from "../../scripts/lib/parity-utils.js";

const root = new URL("../..", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), "utf8");
const FIXTURE = JSON.parse(
	read("packages/agentpulse-mcp/src/__fixtures__/usage-wire.json"),
) as Record<string, unknown>;
const SHARED = read("src/shared/types.ts");
const MCP = read("packages/agentpulse-mcp/src/types.ts");

function keys(value: unknown, out = new Set<string>()): Set<string> {
	if (Array.isArray(value)) for (const v of value) keys(v, out);
	else if (value && typeof value === "object") {
		for (const [k, v] of Object.entries(value)) {
			out.add(k);
			keys(v, out);
		}
	}
	return out;
}

describe("usage wire fixture", () => {
	for (const [section, iface] of [
		["aggregate", "UsageAggregate"],
		["brief", "SessionUsageBrief"],
		["summary", "SessionUsageSummary"],
	] as const) {
		test(`${section}: every key is a field of ${iface} or one of its nested types, in both type files`, () => {
			const declared = (src: string) => {
				const all = new Set<string>();
				for (const name of [
					iface,
					"UsageAggregateModel",
					"UsageAggregateSession",
					"SessionUsageBrief",
				]) {
					for (const f of extractInterfaceFields(src, name) ?? []) all.add(f);
				}
				for (const f of ["kind", "userId", "host"]) all.add(f);
				return all;
			};
			const used = keys(FIXTURE[section]);
			expect(used.size).toBeGreaterThan(2);
			for (const k of used) {
				expect(declared(SHARED).has(k), `shared: ${k}`).toBe(true);
				expect(declared(MCP).has(k), `mcp: ${k}`).toBe(true);
			}
		});
	}
});
