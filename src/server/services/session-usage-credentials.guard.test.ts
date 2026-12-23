/** The files that read or send usage never touch a model credential (AGEN-164). */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/** Every file that reads usage from an agent or sends it to the server. */
const USAGE_SENDER_FILES = [
	"src/shared/agent-usage.ts",
	"src/shared/agent-usage-claude.ts",
	"src/supervisor/providers/claude-usage.ts",
	"src/supervisor/services/codex-usage-sender.ts",
	"src/supervisor/services/usage-lane.ts",
	"src/supervisor/services/usage-state.ts",
	"scripts/relay.ts",
] as const;

const FORBIDDEN = [
	"ANTHROPIC_API_KEY",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"OPENAI_API_KEY",
	"apiKeyHelper",
	"auth.json",
];

describe("usage senders hold no model credential", () => {
	test("the list names the relay and the Claude accumulator", () => {
		expect(USAGE_SENDER_FILES).toContain("scripts/relay.ts");
		expect(USAGE_SENDER_FILES).toContain("src/shared/agent-usage-claude.ts");
		for (const f of USAGE_SENDER_FILES) expect(existsSync(join(ROOT, f)), f).toBe(true);
	});

	test("none of them mentions one", () => {
		const offenders: string[] = [];
		for (const f of USAGE_SENDER_FILES) {
			const text = readFileSync(join(ROOT, f), "utf-8");
			for (const token of FORBIDDEN) if (text.includes(token)) offenders.push(`${f}: ${token}`);
		}
		expect(offenders).toEqual([]);
	});
});
