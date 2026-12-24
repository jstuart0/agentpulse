/**
 * The transcript cursor row (AGEN-163): what the worker persists, what survives a restart, and what the
 * database refuses. Runs on both dialects: `AGENTPULSE_TEST_BACKEND=postgres DATABASE_URL=... bun test`.
 */
import "../db/__test_db.js";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { getDb, initializeDatabase } from "../db/client.js";
import { events, sessions, transcriptCursors } from "../db/schema/index.js";
import { executeRows } from "../db/sql-helpers.js";
import { isPostgresTest } from "../test-utils/backend.js";
import {
	claudeAssistantLine,
	makeFixtureHome,
	writeLines,
} from "../test-utils/transcript-fixtures.js";
import { TranscriptSyncWorker } from "./transcript-sync.js";

await initializeDatabase();
const fx = makeFixtureHome("ts-cursor-");
afterAll(() => rmSync(fx.home, { recursive: true, force: true }));

beforeEach(async () => {
	await getDb().delete(sessions);
});

const make = () =>
	new TranscriptSyncWorker({
		env: { CODEX_HOME: "", CLAUDE_CONFIG_DIR: "", XDG_CONFIG_HOME: "" },
		home: fx.home,
		setting: () => "on",
		containerProbe: () => false,
	});

async function seed(id: string, path: string | null, metadata: Record<string, unknown> = {}) {
	await getDb().insert(sessions).values({
		sessionId: id,
		displayName: id,
		agentType: "claude_code",
		status: "active",
		transcriptPath: path,
		cwd: "/work/repo",
		metadata,
	});
}

async function cursorOf(id: string) {
	const [row] = await getDb()
		.select()
		.from(transcriptCursors)
		.where(eq(transcriptCursors.sessionId, id));
	return row;
}

async function count(id: string) {
	const rows = await getDb().select().from(events).where(eq(events.sessionId, id));
	return rows.filter((r) => r.eventType === "TranscriptAssistantMessage").length;
}

describe("transcript_cursors", () => {
	test("a pass stores the offset, the file identity and the head, state ok", async () => {
		const file = fx.claudeFile("cur-1");
		const line = claudeAssistantLine("one");
		writeLines(file, line);
		await seed("cur-1", file);
		await make().tick();
		const row = await cursorOf("cur-1");
		expect(row?.byteOffset).toBe(line.length);
		expect(row?.state).toBe("ok");
		expect(row?.headLen).toBe(line.length);
		expect(row?.headHash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.fileIno).toMatch(/^\d+$/);
		expect(row?.skipping).toBe(false);
	});

	test("(atomic) a cursor write that fails after the rows rolls the rows back: the retry stores each line once", async () => {
		const id = "cur-atomic";
		const file = fx.claudeFile(id);
		// More lines than the content window remembers (50), so a re-read of committed rows would duplicate.
		const lines = Array.from({ length: 70 }, (_, i) => claudeAssistantLine(`atomic-${i}`));
		writeLines(file, ...lines);
		await seed(id, file);
		const db = getDb();
		const run = (q: string) => executeRows(db, sql.raw(q));
		if (isPostgresTest) {
			await run(
				"CREATE OR REPLACE FUNCTION ap_cursor_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'cursor write refused'; END $$ LANGUAGE plpgsql",
			);
			await run(
				"CREATE TRIGGER ap_cursor_fail BEFORE INSERT OR UPDATE ON transcript_cursors FOR EACH ROW EXECUTE FUNCTION ap_cursor_fail()",
			);
		} else {
			await run(
				"CREATE TRIGGER ap_cursor_fail BEFORE INSERT ON transcript_cursors BEGIN SELECT RAISE(ABORT, 'cursor write refused'); END",
			);
		}
		try {
			await make().tick();
			expect(await count(id)).toBe(0);
			expect(await cursorOf(id)).toBeUndefined();
		} finally {
			await run(`DROP TRIGGER ap_cursor_fail${isPostgresTest ? " ON transcript_cursors" : ""}`);
			if (isPostgresTest) await run("DROP FUNCTION IF EXISTS ap_cursor_fail()");
		}
		await make().tick();
		expect(await count(id)).toBe(70);
		await make().tick();
		expect(await count(id)).toBe(70);
		expect((await cursorOf(id))?.byteOffset).toBeGreaterThan(0);
	});

	test("a restart (a new worker) continues from the stored offset and adds no duplicates", async () => {
		const file = fx.claudeFile("cur-2");
		const one = claudeAssistantLine("one");
		writeLines(file, one);
		await seed("cur-2", file);
		await make().tick();
		writeLines(file, one, claudeAssistantLine("two"));
		await make().tick();
		await make().tick();
		expect(await count("cur-2")).toBe(2);
	});

	test("a legacy metadata cursor is adopted into a row on the first pass", async () => {
		const file = fx.claudeFile("cur-3");
		const one = claudeAssistantLine("one");
		writeLines(file, one, claudeAssistantLine("two"));
		await seed("cur-3", file, { transcriptCursor: { offset: one.length } });
		await make().tick();
		expect(await count("cur-3")).toBe(1);
		expect((await cursorOf("cur-3"))?.headHash).toBeTruthy();
	});

	test("an excluded row is judged again at a restart, and synced once no rule matches (L2)", async () => {
		const file = fx.claudeFile("cur-4");
		writeLines(file, claudeAssistantLine("now allowed"));
		await seed("cur-4", file);
		await getDb().insert(transcriptCursors).values({
			sessionId: "cur-4",
			state: "excluded",
			updatedAt: new Date().toISOString(),
		});
		await make().tick();
		expect(await count("cur-4")).toBe(1);
		expect((await cursorOf("cur-4"))?.state).toBe("ok");
	});

	test("a rejected row is cleared at the first resolution of a new process, then judged again", async () => {
		const file = fx.claudeFile("cur-5");
		writeLines(file, claudeAssistantLine("now allowed"));
		await seed("cur-5", file);
		await getDb().insert(transcriptCursors).values({
			sessionId: "cur-5",
			state: "rejected",
			rejectReason: "outside_root",
			updatedAt: new Date().toISOString(),
		});
		await make().tick();
		expect(await count("cur-5")).toBe(1);
		expect((await cursorOf("cur-5"))?.state).toBe("ok");
	});

	test("deleting the session deletes its cursor", async () => {
		const file = fx.claudeFile("cur-6");
		writeLines(file, claudeAssistantLine("one"));
		await seed("cur-6", file);
		await make().tick();
		expect(await cursorOf("cur-6")).toBeDefined();
		await getDb().delete(sessions).where(eq(sessions.sessionId, "cur-6"));
		expect(await cursorOf("cur-6")).toBeUndefined();
	});

	test("the state column refuses a word outside the closed three", async () => {
		await seed("cur-7", null);
		let refused = false;
		try {
			await getDb().insert(transcriptCursors).values({
				sessionId: "cur-7",
				state: "bogus",
				updatedAt: new Date().toISOString(),
			});
		} catch {
			refused = true;
		}
		expect(refused).toBe(true);
	});
});
