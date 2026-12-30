/**
 * AGEN-183: the index read's latency target, p95 under 100 ms over 40 reads of a 50,000-event session among
 * 500,000 events, through the route. The long session holds the oldest ids, the worst place for a
 * newest-first read. Runs with AGENTPULSE_SLOW_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import "../../db/__test_db.js";
import type { FileChangeIndex } from "../../../shared/file-changes.js";

const { config } = await import("../../config.js");
const { getDb, initializeDatabase } = await import("../../db/client.js");
const { executeRows } = await import("../../db/sql-helpers.js");
const { sessionsRouter } = await import("../../routes/sessions.js");
const F = await import("../../test-utils/file-changes-fixtures.js");

const app = new Hono().route("/api/v1", sessionsRouter);
const isPg = config.dialect === "postgres";
const originalDisableAuth = config.disableAuth;
const SESSION_EVENTS = 50_000;
const OTHER_EVENTS = 450_000;
const READS = 40;
const TARGET_MS = 100;
const BYTE_STOP = 1024 * 1024;

/** A session where every tenth event is an edit of `lines` lines and every hundredth a prompt. */
async function longSession(lines: number): Promise<string> {
	const sessionId = await F.newSession();
	const before = Array.from({ length: lines }, (_, i) => `const value${i} = ${i};`).join("\n");
	const after = before.replace(/value1\b/, "renamed").concat("\nexport {};");
	const rows = Array.from({ length: SESSION_EVENTS }, (_, i) => {
		if (i % 100 === 0) return F.promptRow(`prompt ${i}`);
		if (i % 10 === 5) {
			return F.editRow({
				toolInput: { file_path: `src/f${i % 37}.ts`, old_string: before, new_string: after },
			});
		}
		return F.noiseRow();
	});
	await F.seed(sessionId, rows);
	return sessionId;
}

async function others(): Promise<void> {
	const sessionId = await F.newSession();
	const series = isPg
		? sql`SELECT ${sessionId}, 'PostToolUse', 'tool_event', 'Read', '{}', '2026-10-04 10:00:00' FROM generate_series(1, ${sql.raw(String(OTHER_EVENTS))})`
		: sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${sql.raw(String(OTHER_EVENTS))})
			SELECT ${sessionId}, 'PostToolUse', 'tool_event', 'Read', '{}', '2026-10-04 10:00:00' FROM n`;
	await executeRows(
		getDb(),
		sql`INSERT INTO events (session_id, event_type, category, tool_name, raw_payload, created_at) ${series}`,
	);
}

describe.skipIf(!process.env.AGENTPULSE_SLOW_TESTS)("file-change index latency", () => {
	const sessions: [string, string][] = [];

	beforeAll(async () => {
		await initializeDatabase();
		(config as Record<string, unknown>).disableAuth = true;
		// About 1 KiB of input an edit (200 rows a page), and about 30 KiB (a page ends on bytes).
		sessions.push(["row-capped", await longSession(20)]);
		sessions.push(["byte-capped", await longSession(600)]);
		await others();
		await executeRows(getDb(), isPg ? sql`VACUUM (ANALYZE) events` : sql`ANALYZE events`);
	}, 600_000);
	afterAll(async () => {
		(config as Record<string, unknown>).disableAuth = originalDisableAuth;
		await F.removeSeeded();
	}, 600_000);

	for (const shape of ["row-capped", "byte-capped"]) {
		test(`p95 under ${TARGET_MS} ms, ${shape}`, async () => {
			const sessionId = sessions.find(([name]) => name === shape)?.[1] as string;
			const times: number[] = [];
			let beforeId: number | null = null;
			let rows = 0;
			let bytes = 0;
			for (let i = 0; i < READS; i++) {
				const query: string = beforeId === null ? "" : `?beforeId=${beforeId}`;
				const started = performance.now();
				const res = await app.request(`/api/v1/sessions/${sessionId}/file-changes${query}`);
				const page = (await res.json()) as FileChangeIndex;
				times.push(performance.now() - started);
				expect(res.status).toBe(200);
				rows = page.prompts.length + page.edits.length;
				bytes = JSON.stringify(page).length;
				const input = shape === "byte-capped" ? page.edits.length * 30_000 : 0;
				if (page.nextBeforeId !== null) expect(rows === 200 || input > BYTE_STOP).toBe(true);
				// Half the reads are the newest page, half walk back through older ones.
				beforeId = i % 2 === 0 ? page.nextBeforeId : null;
			}
			times.sort((a, b) => a - b);
			const at = (p: number) => times[Math.ceil(p * times.length) - 1]?.toFixed(1);
			console.log(
				`[latency] ${config.dialect} ${shape}: p50=${at(0.5)} p95=${at(0.95)} max=${at(1)} ms; rows=${rows} answerBytes=${bytes}`,
			);
			expect(Number(at(0.95))).toBeLessThan(TARGET_MS);
		}, 120_000);
	}
});
