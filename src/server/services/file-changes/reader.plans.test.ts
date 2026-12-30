/**
 * AGEN-183: the plans of the file-change reader's own statements, on the dialect under test. The fixture
 * is the trap for a newest-first read: an analysed table where the session's events are the oldest ids,
 * so walking the primary key backwards would pass every other session's rows first.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import "../../db/__test_db.js";

const { config } = await import("../../config.js");
const { getDb, getSqlite, initializeDatabase } = await import("../../db/client.js");
const { MAX_EVENT_ID, executeRows } = await import("../../db/sql-helpers.js");
const F = await import("../../test-utils/file-changes-fixtures.js");
const R = await import("./reader.js");

const isPg = config.dialect === "postgres";
let sessionId: string;
let ids: number[];

beforeAll(async () => {
	await initializeDatabase();
	sessionId = await F.newSession();
	ids = await F.seed(
		sessionId,
		Array.from({ length: 300 }, (_, i) => (i % 10 === 0 ? F.promptRow() : F.editRow())),
	);
	for (let other = 0; other < 20; other++) {
		const noise = await F.newSession();
		await F.seed(
			noise,
			Array.from({ length: 2000 }, () => F.noiseRow()),
		);
	}
	// Postgres prices an index-only scan by the visibility map, which autovacuum keeps in a real install.
	await executeRows(getDb(), isPg ? sql`VACUUM (ANALYZE) events` : sql`ANALYZE events`);
}, 180_000);
afterAll(async () => {
	await F.removeSeeded();
	await executeRows(getDb(), sql`ANALYZE events`);
}, 180_000);

async function planOf(statement: { text: string; params: unknown[] }): Promise<string> {
	if (!isPg) {
		const rows = getSqlite()
			.query(`EXPLAIN QUERY PLAN ${statement.text}`)
			.all(...(statement.params as never[])) as { detail: string }[];
		return rows.map((r) => r.detail).join("\n");
	}
	const client = (
		getDb() as unknown as {
			$client: { unsafe: (text: string, params: unknown[], options: object) => Promise<unknown> };
		}
	).$client;
	const rows = (await client.unsafe(`EXPLAIN (COSTS OFF) ${statement.text}`, statement.params, {
		prepare: false,
	})) as Record<string, string>[];
	return rows.map((r) => r["QUERY PLAN"]).join("\n");
}

/**
 * A read of the whole of `events`, or of other sessions' rows. On Postgres a session filter is harmless
 * over a list of ids, which is bounded, and nowhere else.
 */
function readsAllEvents(plan: string): boolean {
	if (!isPg) return /^SCAN (events|e)\b/m.test(plan);
	return (
		/Seq Scan on events/.test(plan) || /Index Cond: \(id < .*\n\s*Filter: .*session_id/.test(plan)
	);
}

// A window smaller than the session: below that, gathering the whole session is the right plan.
const windowStatement = (): { text: string; params: unknown[] } =>
	F.toText(
		R.buildWindowStatement({
			sessionId,
			beforeId: MAX_EVENT_ID,
			agentType: "claude_code",
			window: 100,
			rows: 20,
		}),
	);

test("the window picks its ids through the session index", async () => {
	const plan = await planOf(windowStatement());
	console.log(`[plan] window\n${plan}`);
	// SQLite's single-column index is (session_id, rowid): the same seek in the same order.
	expect(plan).toMatch(
		isPg
			? /idx_events_session_id_id/
			: /idx_events_session_id(_id \(session_id=\? AND id<\?| \(session_id=\? AND rowid<\?)/,
	);
	expect(readsAllEvents(plan), plan).toBe(false);
	// The index gives the order, so nothing gathers the whole session to sort it.
	if (isPg)
		expect(plan).toMatch(
			/Limit\n\s*->\s*Index (Only )?Scan Backward using idx_events_session_id_id/,
		);
});

test("the input and detail statements never read all of events", async () => {
	const params = () => ({
		sessionId,
		ids: ids.slice(0, 20),
		editBytes: R.FILE_CHANGE_LIMITS.editBytes,
		budget: R.FILE_CHANGE_LIMITS.pageBytes,
	});
	const statements: [string, SQL][] = [
		["input", R.buildInputStatement(params())],
		["detail", R.buildDetailStatement({ ...params(), agentType: "claude_code" })],
	];
	for (const [name, statement] of statements) {
		const plan = await planOf(F.toText(statement));
		console.log(`[plan] ${name}\n${plan}`);
		expect(plan, name).toMatch(
			isPg ? /idx_events_session_id_id|events_pkey/ : /idx_events_session_id_id|PRIMARY KEY/,
		);
		expect(readsAllEvents(plan), `${name}\n${plan}`).toBe(false);
	}
});

test("control: the window without its session filter is caught", async () => {
	const real = windowStatement();
	// The bind positions stay, so only the filter and its sort key change.
	const text = isPg
		? real.text
				.replace(
					/\(session_id, id\) > \(\$1, 0\) AND \(session_id, id\) < \(\$2, \$3\)/,
					"$1::text IS NOT NULL AND $2::text IS NOT NULL AND id < $3",
				)
				.replace("ORDER BY session_id DESC, id DESC", "ORDER BY id DESC")
		: real.text.replace("session_id = ? AND", "? IS NOT NULL AND");
	expect(text).not.toBe(real.text);
	const plan = await planOf({ text, params: real.params });
	console.log(`[plan] control\n${plan}`);
	expect(plan.includes("idx_events_session_id"), plan).toBe(false);
});
