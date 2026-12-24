/** The file lists the usage guards scan (AGEN-164); `usage-managed-lists.test.ts` holds them to what the plans name. */
import { readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/** Files that read usage from an agent or send it: none may touch a model credential. */
export const USAGE_SENDER_FILES: readonly string[] = [
	"src/shared/agent-usage.ts",
	"src/shared/agent-usage-claude.ts",
	"src/supervisor/providers/claude-usage.ts",
	"src/supervisor/providers/claude-stream.ts",
	"src/supervisor/providers/claude-headless.ts",
	"src/supervisor/providers/codex-managed.ts",
	"src/supervisor/services/codex-usage-sender.ts",
	"src/supervisor/services/codex-observer.ts",
	"src/supervisor/services/usage-lane.ts",
	"src/supervisor/services/usage-state.ts",
	"src/supervisor/services/report-gate.ts",
	"src/server/services/supervisor-rate-limits.ts",
	"scripts/relay.ts",
];

/** Every server service file of the usage feature, found on disk so a new one is covered without a list edit. */
export function serverUsageFiles(): string[] {
	const dir = join(ROOT, "src/server/services");
	return readdirSync(dir)
		.filter((n) => /^session-usage.*\.ts$/.test(n) && !/\.test\.ts$/.test(n))
		.map((n) => `src/server/services/${n}`);
}

export const CREDENTIAL_GUARD_FILES: readonly string[] = [
	...USAGE_SENDER_FILES,
	...serverUsageFiles(),
];

/** The managed plan's seven files (the plan's step 1.4): both guards must scan each. */
export const MANAGED_USAGE_FILES = [
	"src/supervisor/services/report-gate.ts",
	"src/supervisor/services/usage-lane.ts",
	"src/supervisor/providers/claude-stream.ts",
	"src/supervisor/providers/claude-headless.ts",
	"src/supervisor/providers/codex-managed.ts",
	"src/supervisor/providers/claude-usage.ts",
	"src/supervisor/services/usage-state.ts",
] as const;

export const FORBIDDEN_CREDENTIAL_TOKENS = [
	"ANTHROPIC_API_KEY",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"OPENAI_API_KEY",
	"apiKeyHelper",
	"auth.json",
	"credentials.json",
	"oauth/usage",
] as const;
