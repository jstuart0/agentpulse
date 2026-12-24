/**
 * The window between the final consent check and the provider request is as small as the code can make it
 * (AGEN-165): the request is built first, the guarded lease is the last await, and nothing awaits between it and
 * `adapter.complete(`. A revocation landing in that gap is a stated residual, not something more code can close.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "executor.ts"), "utf8");

describe("analysis send order", () => {
	const lease = source.indexOf("await renewLeaseIfConsented(");
	const send = source.indexOf("await adapter.complete(");
	const build = source.indexOf("buildAnalysisLlmRequest(");

	test("population floor: the three anchors exist, once each", () => {
		expect(lease).toBeGreaterThan(0);
		expect(send).toBeGreaterThan(lease);
		expect(source.split("adapter.complete(").length - 1).toBe(1);
		expect(source.split("await renewLeaseIfConsented(").length - 1).toBe(1);
	});

	test("the request is built before the lease", () => {
		expect(build).toBeGreaterThan(0);
		expect(build).toBeLessThan(lease);
	});

	test("no await between the lease and the send", () => {
		const between = source.slice(lease + "await renewLeaseIfConsented(".length, send);
		expect(between).not.toMatch(/\bawait\b/);
	});

	test("the check is not vacuous: an await inserted there would be seen", () => {
		const mutated = `${source.slice(0, send)}await Promise.resolve();\n${source.slice(send)}`;
		const between = mutated.slice(
			lease + "await renewLeaseIfConsented(".length,
			mutated.indexOf("await adapter.complete("),
		);
		expect(between).toMatch(/\bawait\b/);
	});
});
