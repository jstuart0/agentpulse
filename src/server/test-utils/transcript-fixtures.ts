/**
 * Fixtures for the transcript sync tests: a throwaway home with name-bound transcript files under it, and
 * session rows pointing at them. Everything lives under the OS temp directory. Import the test database
 * (`../db/__test_db.js`) before this module in a test that writes sessions.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentType } from "../../shared/types.js";

export const CODEX_THREAD_ID = "01a0e994-8966-7df2-9441-cb89cc6ae1aa";

export type FixtureHome = {
	home: string;
	env: Record<string, string>;
	claudeRoot: string;
	codexRoot: string;
	claudeFile(sessionId: string, project?: string): string;
	codexFile(threadId: string, day?: string): string;
};

/** A home with `.claude/projects` and `.codex/sessions` laid out the way the agents lay them out. */
export function makeFixtureHome(prefix = "ap-transcripts-"): FixtureHome {
	const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	const claudeRoot = join(home, ".claude", "projects");
	const codexRoot = join(home, ".codex", "sessions");
	mkdirSync(claudeRoot, { recursive: true });
	mkdirSync(codexRoot, { recursive: true });
	return {
		home,
		env: {},
		claudeRoot,
		codexRoot,
		claudeFile(sessionId, project = "-work-repo") {
			const dir = join(claudeRoot, project);
			mkdirSync(dir, { recursive: true });
			return join(dir, `${sessionId}.jsonl`);
		},
		codexFile(threadId, day = "2026/09/28") {
			const dir = join(codexRoot, day);
			mkdirSync(dir, { recursive: true });
			return join(dir, `rollout-2026-09-28T15-53-41-${threadId}.jsonl`);
		},
	};
}

export function claudeAssistantLine(text: string, extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({
		type: "assistant",
		uuid: `u-${Math.abs(hash(text))}`,
		timestamp: "2026-09-28T00:00:00Z",
		message: { content: [{ type: "text", text }] },
		...extra,
	})}\n`;
}

export function codexAgentLine(message: string, extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({
		type: "event_msg",
		timestamp: "2026-09-28T00:00:00Z",
		payload: { type: "agent_message", message, phase: "final", ...extra },
	})}\n`;
}

function hash(text: string): number {
	let h = 0;
	for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
	return h;
}

export function writeLines(path: string, ...lines: string[]): void {
	writeFileSync(path, lines.join(""));
}

export type SeedSession = {
	sessionId: string;
	agentType?: AgentType;
	transcriptPath: string | null;
	cwd?: string | null;
	status?: string;
	lastActivityAt?: string;
	metadata?: Record<string, unknown>;
};
