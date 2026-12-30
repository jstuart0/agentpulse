/**
 * AGEN-183: rows for the file-change reads, and the statements they run. Import a `__test_db` module
 * before this one, so the database it binds to is a temporary one.
 */
import { spyOn } from "bun:test";
import type { SQL } from "drizzle-orm";
import { inArray } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

const { config } = await import("../config.js");
const { getDb } = await import("../db/client.js");
const { events, sessions } = await import("../db/schema/index.js");

export type EventSeed = Omit<typeof events.$inferInsert, "sessionId" | "rawPayload">;

const created: string[] = [];

export async function newSession(agentType = "claude_code"): Promise<string> {
	const sessionId = `fc-${crypto.randomUUID()}`;
	await getDb().insert(sessions).values({ sessionId, agentType });
	created.push(sessionId);
	return sessionId;
}

/** Inserts the rows in order and returns their ids, ascending. */
export async function seed(sessionId: string, rows: readonly EventSeed[]): Promise<number[]> {
	const ids: number[] = [];
	for (let i = 0; i < rows.length; i += 500) {
		const inserted = await getDb()
			.insert(events)
			.values(rows.slice(i, i + 500).map((row) => ({ ...row, sessionId, rawPayload: {} })))
			.returning({ id: events.id });
		for (const row of inserted) ids.push(row.id);
	}
	return ids.sort((a, b) => a - b);
}

export async function removeSeeded(): Promise<void> {
	for (let i = 0; i < created.length; i += 50) {
		const batch = created.slice(i, i + 50);
		await getDb().delete(events).where(inArray(events.sessionId, batch));
		await getDb().delete(sessions).where(inArray(sessions.sessionId, batch));
	}
	created.length = 0;
}

export const promptRow = (content: string | null = "do the thing"): EventSeed => ({
	eventType: "UserPromptSubmit",
	category: "prompt",
	content,
});

export const noiseRow = (): EventSeed => ({
	eventType: "PostToolUse",
	category: "tool_event",
	toolName: "Read",
	toolInput: { file_path: "a.ts" },
});

export const toolRow = (
	toolName: string,
	toolInput: unknown,
	over: Partial<EventSeed> = {},
): EventSeed => ({
	eventType: "PostToolUse",
	category: "tool_event",
	toolName,
	toolInput: toolInput as Record<string, unknown>,
	...over,
});

export const editRow = (over: Partial<EventSeed> = {}): EventSeed =>
	toolRow("Edit", { file_path: "a.ts", old_string: "one\ntwo\n", new_string: "one\nTWO\n" }, over);

/** An `Edit` input whose stored JSON is exactly `bytes` long, filled by `fill`. */
export function inputOfBytes(bytes: number, fill: (bytes: number) => string) {
	const shell = { file_path: "a.ts", content: "" };
	const room = bytes - Buffer.byteLength(JSON.stringify(shell));
	return { ...shell, content: fill(room) };
}

export interface CapturedStatement {
	text: string;
	params: unknown[];
}

/** Every raw statement run while `fn` runs, in the order the database got them. */
export async function captureStatements<T>(
	fn: () => Promise<T>,
): Promise<{ result: T; statements: CapturedStatement[] }> {
	const statements: CapturedStatement[] = [];
	const isPg = config.dialect === "postgres";
	const db = getDb() as unknown as Record<string, (...a: unknown[]) => unknown>;
	const method = isPg ? "execute" : "all";
	const original = (db[method] as (...a: unknown[]) => unknown).bind(db);
	const spy = spyOn(db, method).mockImplementation((query: unknown, ...rest: unknown[]) => {
		statements.push(toText(query as SQL));
		return original(query, ...rest);
	});
	try {
		return { result: await fn(), statements };
	} finally {
		spy.mockRestore();
	}
}

export function toText(query: SQL): CapturedStatement {
	const dialect = config.dialect === "postgres" ? new PgDialect() : new SQLiteSyncDialect();
	const out = dialect.sqlToQuery(query);
	return { text: out.sql, params: out.params };
}
