/**
 * A structural Codex observer post (AGEN-163, D14) is ingested like any other: a session row appears, events
 * are stored, and with no `cwd` and no `transcript_path` nothing is left for transcript sync to read.
 */
import "../db/__test_db.js";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { HookEventPayload } from "../../shared/types.js";
import { getDb, initializeDatabase } from "../db/client.js";
import { events, sessions } from "../db/schema/index.js";
import { processHookEvent } from "./event-processor.js";

beforeAll(async () => {
	await initializeDatabase();
});

const post = (body: Record<string, unknown>) =>
	processHookEvent(body as unknown as HookEventPayload, "codex_cli");

describe("structural Codex bodies", () => {
	const id = `structural-${crypto.randomUUID()}`;

	test("a session is created with no directory and no transcript path", async () => {
		await post({ session_id: id, hook_event_name: "SessionStart", model: "gpt-5" });
		const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, id));
		expect(row).toBeDefined();
		expect(row?.agentType).toBe("codex_cli");
		expect(row?.cwd ?? null).toBeNull();
		expect(JSON.stringify(row?.metadata ?? {})).not.toContain("transcriptPath");
	});

	test("tool events with a name and an id are stored", async () => {
		await post({
			session_id: id,
			hook_event_name: "PreToolUse",
			tool_name: "shell",
			tool_use_id: "c1",
		});
		await post({
			session_id: id,
			hook_event_name: "PostToolUse",
			tool_name: "shell",
			tool_use_id: "c1",
		});
		const rows = await getDb().select().from(events).where(eq(events.sessionId, id));
		expect(rows.some((r) => r.toolName === "shell")).toBe(true);
	});

	test("a turn boundary (Stop) ends the working state", async () => {
		await post({ session_id: id, hook_event_name: "UserPromptSubmit" });
		await post({ session_id: id, hook_event_name: "Stop", turn_id: "t1" });
		const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, id));
		expect(row?.isWorking).toBe(false);
		expect(row?.lastAgentTurnCompletedAt).toBeTruthy();
	});
});
