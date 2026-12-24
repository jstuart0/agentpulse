/**
 * Plans and timing of the analysis scope statements (AGEN-165, step 13). Slow: runs under `bun run test:slow`.
 * Asserts the window resolves through a created_at index (on SQLite either `idx_events_created_at_id` or the
 * legacy `idx_events_created_at`, which is (created_at, rowid)) and the per-session counts read the covering
 * `(session_id, id)` index, then (SQLite) percy's ceiling: median of 9 runs <= 25 ms, any run <= 50 ms, over events
 * with 4 KiB payloads. Row counts scale with AGENTPULSE_ANALYSIS_PLAN_ROWS (default 200,000 timing rows; the plan
 * shape is the same at any size).
 */
import { beforeAll, expect, test } from "bun:test";
import "../../../db/__test_db.js";
import { describePostgresOnly, describeSqliteOnly } from "../../../test-utils/backend.js";

const slow = process.env.AGENTPULSE_SLOW_TESTS === "1";
const { sql } = await import("drizzle-orm");
const { getDb, getSqlite, initializeDatabase } = await import("../../../db/client.js");
const scope = await import("./scope.js");
const { countDbCalls } = await import("../../../test-utils/db-call-counter.js");

const ROWS = Number(process.env.AGENTPULSE_ANALYSIS_PLAN_ROWS ?? 200_000);
const SID = "plan-analysis-s1";
const FROM = new Date("2040-01-01T00:00:00Z");
const TO = new Date("2040-01-02T00:00:00Z");

beforeAll(async () => {
	if (!slow) return;
	await initializeDatabase();
});
describeSqliteOnly("on SQLite", () => {
	test.skipIf(!slow)(
		"plans use the created_at index and the covering session index; timing holds",
		async () => {
			const sqlite = getSqlite();
			sqlite.run(
				"INSERT INTO sessions (id, session_id, agent_type, status) VALUES (lower(hex(randomblob(16))), ?, 'claude_code', 'active')",
				[SID],
			);
			const payload = "x".repeat(4096);
			sqlite.run(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS})
			 INSERT INTO events (session_id, event_type, raw_payload, content, created_at)
			 SELECT ?, 'UserPromptSubmit', '{}', ?, strftime('%Y-%m-%d %H:%M:%S', '2040-01-01 00:00:00', '+' || (i % 80000) || ' seconds') FROM n`,
				[SID, payload],
			);
			sqlite.run("ANALYZE");
			const planOf = (q: string, params: Array<string | number>) =>
				(sqlite.query(`EXPLAIN QUERY PLAN ${q}`).all(...params) as Array<{ detail: string }>)
					.map((r) => r.detail)
					.join(" | ");
			// events.id is the rowid, so the legacy idx_events_created_at is (created_at, id) too: either index
			// satisfies the order with no sort, and the planner may pick either.
			const windowPlan = planOf(
				"SELECT id FROM events WHERE created_at >= ? ORDER BY created_at, id LIMIT 1",
				["2040-01-01 00:00:00"],
			);
			expect(windowPlan).toMatch(
				/SEARCH events USING (COVERING )?INDEX idx_events_created_at(_id)? \(created_at>\?\)/,
			);
			expect(windowPlan).not.toContain("TEMP B-TREE");
			const countPlan = planOf(
				"SELECT COUNT(*) FROM (SELECT 1 FROM events WHERE session_id = ? AND id BETWEEN ? AND ? LIMIT 50001)",
				[SID, 1, 1_000_000_000],
			);
			expect(countPlan).toContain("COVERING INDEX");
			// The figure is per statement, so the divisor is the statements one call really issues.
			const statements = await countDbCalls(async () => {
				await scope.countWindow([SID], FROM, TO);
			});
			expect(statements).toBeGreaterThanOrEqual(4);
			const times: number[] = [];
			for (let i = 0; i < 9; i++) {
				const started = performance.now();
				await scope.countWindow([SID], FROM, TO);
				times.push(performance.now() - started);
			}
			times.sort((a, b) => a - b);
			const perStatement = times.map((t) => t / statements);
			expect(perStatement[4] ?? 0).toBeLessThanOrEqual(25);
			expect(perStatement.at(-1) ?? 0).toBeLessThanOrEqual(50);
		},
		// Seeding 200,000 rows with 4 KiB payloads takes over bun's 5 s default (13 s measured).
		120_000,
	);
});

const SMALL_ROWS = Number(process.env.AGENTPULSE_ANALYSIS_PLAN_SMALL_ROWS ?? 1_000_000);

describeSqliteOnly("on SQLite, many small rows", () => {
	test.skipIf(!slow)(
		"the per-session count reads the covering index at a million small rows over many sessions",
		async () => {
			const sqlite = getSqlite();
			sqlite.run(
				`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
			 INSERT INTO sessions (id, session_id, agent_type, status) SELECT lower(hex(randomblob(16))), 'plan-small-' || i, 'claude_code', 'active' FROM n`,
			);
			sqlite.run(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${SMALL_ROWS})
			 INSERT INTO events (session_id, event_type, raw_payload, created_at)
			 SELECT 'plan-small-' || (i % 1000), 'UserPromptSubmit', '{}', strftime('%Y-%m-%d %H:%M:%S', '2041-01-01 00:00:00', '+' || (i % 80000) || ' seconds') FROM n`,
			);
			sqlite.run("ANALYZE");
			const plan = (
				(await getDb().all(
					sql`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM (SELECT 1 FROM events WHERE ${scope.sessionEventsInRange(sql`${"plan-small-7"}`, 1, 1_000_000_000)} LIMIT 50001) AS capped`,
				)) as Array<{ detail: string }>
			)
				.map((r) => r.detail)
				.join(" | ");
			expect(plan).toContain("COVERING INDEX");
			expect(plan).not.toContain("SCAN events");
			const started = performance.now();
			await scope.countWindow(
				["plan-small-7"],
				new Date("2041-01-01T00:00:00Z"),
				new Date("2041-01-02T00:00:00Z"),
			);
			expect(performance.now() - started).toBeLessThanOrEqual(500);
		},
		// Seeding a million rows takes well over bun's 5 s default on a CI runner (16 s measured).
		120_000,
	);
});

describePostgresOnly("on Postgres", () => {
	test.skipIf(!slow)(
		"the window resolves through the created_at index",
		async () => {
			const db = getDb() as unknown as { execute: (q: unknown) => Promise<unknown[]> };
			await db.execute(
				sql`INSERT INTO sessions (id, session_id, agent_type, status) VALUES (gen_random_uuid(), ${SID}, 'claude_code', 'active')`,
			);
			await db.execute(sql`INSERT INTO events (session_id, event_type, raw_payload, created_at)
			SELECT ${SID}, 'UserPromptSubmit', '{}', to_char(timestamp '2040-01-01 00:00:00' + (g % 80000) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS') FROM generate_series(1, ${ROWS}) g`);
			await db.execute(sql`ANALYZE events`);
			const plan = JSON.stringify(
				await db.execute(
					sql`EXPLAIN SELECT id FROM events WHERE created_at >= '2040-01-01 00:00:00' ORDER BY created_at, id LIMIT 1`,
				),
			);
			expect(plan).toContain("idx_events_created_at_id");
		},
		60_000,
	);

	test.skipIf(!slow)(
		"the per-session count and edge reads use the (session_id, id) index",
		async () => {
			const db = getDb() as unknown as { execute: (q: unknown) => Promise<unknown[]> };
			await db.execute(
				sql`INSERT INTO sessions (id, session_id, agent_type, status) SELECT gen_random_uuid(), 'plan-pg-' || g, 'claude_code', 'active' FROM generate_series(0, 199) g`,
			);
			await db.execute(sql`INSERT INTO events (session_id, event_type, raw_payload, created_at)
			SELECT 'plan-pg-' || (g % 200), 'UserPromptSubmit', '{}', to_char(timestamp '2041-01-01 00:00:00' + (g % 80000) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS') FROM generate_series(1, ${SMALL_ROWS}) g`);
			await db.execute(sql`VACUUM ANALYZE events`);
			const plans = [
				sql`EXPLAIN SELECT COUNT(*) FROM (SELECT 1 FROM events WHERE ${scope.sessionEventsInRange(sql`${"plan-pg-7"}`, 1, 1_000_000_000)} LIMIT 50001) AS capped`,
				sql`EXPLAIN SELECT created_at FROM events WHERE ${scope.sessionEventsInRange(sql`${"plan-pg-7"}`, null, 1_000_000_000)} ORDER BY session_id DESC, id DESC LIMIT 1`,
				sql`EXPLAIN SELECT created_at FROM events WHERE ${scope.sessionEventsInRange(sql`${"plan-pg-7"}`, 1, null)} ORDER BY session_id, id LIMIT 1`,
			];
			for (const [i, query] of plans.entries()) {
				const plan = JSON.stringify(await db.execute(query));
				expect(plan).not.toContain("Seq Scan");
				if (i === 0) {
					// The capped count reads the whole id range of one session, so any index that leads on
					// session_id serves it; with these statistics the planner may pick the dedup-key index.
					expect(plan).toMatch(/idx_events_session_id_id|uq_events_session_dedup_key/);
				} else {
					// The edge reads need the (session_id, id) order, which only this index gives.
					expect(plan).toContain("idx_events_session_id_id");
				}
			}
		},
		60_000,
	);
});
