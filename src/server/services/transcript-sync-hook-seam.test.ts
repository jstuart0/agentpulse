/**
 * The seam between hook ingest and transcript sync (AGEN-163): the `transcript_path` a hook carries is stored
 * as the sender wrote it, and the worker then judges it. The payload is a hand-built Claude Code
 * `UserPromptSubmit` shaped as the documented hook input; a captured real payload is a pending manual check.
 */
import "../db/__test_db.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { HookEventPayload } from "../../shared/types.js";
import { getDb, initializeDatabase } from "../db/client.js";
import { events, sessions } from "../db/schema/index.js";
import {
	claudeAssistantLine,
	makeFixtureHome,
	writeLines,
} from "../test-utils/transcript-fixtures.js";
import { processHookEvent } from "./event-processor.js";
import { TranscriptSyncWorker } from "./transcript-sync.js";

const FIXTURE = join(import.meta.dir, "agents/__fixtures__/claude/UserPromptSubmit.json");
const fx = makeFixtureHome("ts-seam-");
afterAll(() => rmSync(fx.home, { recursive: true, force: true }));
beforeAll(async () => {
	await initializeDatabase();
	await getDb().delete(sessions);
});

function payloadWith(path: string): HookEventPayload {
	const text = readFileSync(FIXTURE, "utf8").replace(
		"@@TRANSCRIPT_PATH@@",
		path.replace(/\\/g, "\\\\"),
	);
	return JSON.parse(text) as HookEventPayload;
}

async function worker() {
	return new TranscriptSyncWorker({
		env: { CODEX_HOME: "", CLAUDE_CONFIG_DIR: "", XDG_CONFIG_HOME: "" },
		home: fx.home,
		setting: () => "on",
		containerProbe: () => false,
	});
}

async function texts(id: string): Promise<string[]> {
	const rows = await getDb().select().from(events).where(eq(events.sessionId, id));
	return rows
		.filter((r) => r.eventType === "TranscriptAssistantMessage")
		.map((r) => r.content ?? "");
}

describe("hook to transcript sync", () => {
	test("a hook's name-bound transcript path is stored verbatim and then synced", async () => {
		const sessionId = "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
		const file = fx.claudeFile(sessionId);
		writeLines(file, claudeAssistantLine("sentinel-seam"));
		await processHookEvent(payloadWith(file), "claude_code");
		const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, sessionId));
		expect(row?.transcriptPath).toBe(file);
		await (await worker()).tick();
		expect(await texts(sessionId)).toEqual(["sentinel-seam"]);
	});

	test("a hook naming a file outside the agent's directory stores the path and the worker refuses it", async () => {
		const sessionId = "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
		await getDb().delete(sessions);
		const outside = join(fx.home, "notes.jsonl");
		writeLines(outside, claudeAssistantLine("never-seam"));
		await processHookEvent(payloadWith(outside), "claude_code");
		await (await worker()).tick();
		expect(await texts(sessionId)).toEqual([]);
	});
});
