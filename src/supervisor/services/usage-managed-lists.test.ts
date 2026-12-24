/** The usage guards' file lists keep the managed plan's seven files (AGEN-164): removing one fails here. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CREDENTIAL_GUARD_FILES,
	MANAGED_USAGE_FILES,
	USAGE_SENDER_FILES,
} from "../../server/test-utils/usage-guard-lists.js";

describe("guard lists", () => {
	test("the credential guard scans every managed usage file (named member: usage-lane.ts)", () => {
		expect(MANAGED_USAGE_FILES).toContain("src/supervisor/services/usage-lane.ts");
		expect(MANAGED_USAGE_FILES.length).toBe(7);
		for (const f of MANAGED_USAGE_FILES) expect(CREDENTIAL_GUARD_FILES, f).toContain(f);
	});
	test("the senders list holds every file that may name the usage route", () => {
		for (const f of MANAGED_USAGE_FILES) expect(USAGE_SENDER_FILES, f).toContain(f);
	});
	test("the report gate's session-data fragments name the usage path", () => {
		const text = readFileSync(join(import.meta.dir, "report-gate.test.ts"), "utf-8");
		expect(text).toContain("managed-sessions/");
		expect(text).toMatch(/SESSION_DATA_FRAGMENTS[\s\S]{0,1500}usage/);
	});
});
