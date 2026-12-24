/** The files that read or send usage never touch a model credential (AGEN-164). */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CREDENTIAL_GUARD_FILES,
	FORBIDDEN_CREDENTIAL_TOKENS,
	USAGE_SENDER_FILES,
} from "../test-utils/usage-guard-lists.js";

const ROOT = join(import.meta.dir, "../../..");

function offendersIn(files: readonly string[], read: (f: string) => string): string[] {
	const out: string[] = [];
	for (const f of files) {
		const text = read(f);
		for (const token of FORBIDDEN_CREDENTIAL_TOKENS)
			if (text.includes(token)) out.push(`${f}: ${token}`);
	}
	return out;
}

describe("usage senders hold no model credential", () => {
	test("the list names the relay, the accumulator, the managed providers and the server services", () => {
		for (const f of [
			"scripts/relay.ts",
			"src/shared/agent-usage-claude.ts",
			"src/supervisor/providers/claude-stream.ts",
			"src/supervisor/providers/claude-headless.ts",
			"src/supervisor/services/report-gate.ts",
			"src/supervisor/services/codex-observer.ts",
			"src/server/services/supervisor-rate-limits.ts",
			"src/server/services/session-usage.ts",
		]) {
			expect(CREDENTIAL_GUARD_FILES, f).toContain(f);
		}
		expect(CREDENTIAL_GUARD_FILES.length).toBeGreaterThanOrEqual(USAGE_SENDER_FILES.length + 5);
		for (const f of CREDENTIAL_GUARD_FILES) expect(existsSync(join(ROOT, f)), f).toBe(true);
	});

	test("none of them mentions one", () => {
		expect(
			offendersIn(CREDENTIAL_GUARD_FILES, (f) => readFileSync(join(ROOT, f), "utf-8")),
		).toEqual([]);
	});

	test("self-test: a planted line in any scanned file is caught, for every token", () => {
		for (const token of FORBIDDEN_CREDENTIAL_TOKENS) {
			const planted = (f: string) =>
				f === "scripts/relay.ts" ? `const x = "${token}";` : "// clean";
			expect(offendersIn(CREDENTIAL_GUARD_FILES, planted)).toEqual([`scripts/relay.ts: ${token}`]);
		}
	});
});
