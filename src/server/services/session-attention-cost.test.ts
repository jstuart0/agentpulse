/**
 * What the attention reading costs (S12). 2,000 sessions across three owners, 200 of them waiting and 50
 * held by an open watcher request. On SQLite the timing thresholds are asserted (they gate the server
 * suite); on Postgres the medians are logged and nothing is asserted about time. The statement-count
 * pins gate on both.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./ai/__test_db.js";
import type { Actor } from "../auth/actor.js";
import { isSqliteTest } from "../test-utils/backend.js";

const { getDb, initializeDatabase } = await import("../db/client.js");
const { aiHitlRequests, sessions } = await import("../db/schema/index.js");
const { getSessions, getStats, _setAttentionStatsForTest, _setOperationalCandidateCapForTest } =
	await import("./session-tracker.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");
const { sql } = await import("drizzle-orm");
const { executeRows } = await import("../db/sql-helpers.js");
const { openWatcherCondition } = await import("./watcher-open.js");

const VIEWER: Actor = { userId: "u-admin", label: "user", role: "admin", mode: "team" };
const OWNERS = ["u-one", "u-two", "u-three"];
const TOTAL = 2000;
const WAITING = 200;
const HELD = 50;
const WARMUPS = 2;
const RUNS = 9;
const FACTOR = 3;
const SLACK_MS = 50;
const HEAVY_MS = 120_000;

beforeAll(async () => {
	await initializeDatabase();
	await getDb().delete(aiHitlRequests).execute();
	await getDb().delete(sessions).execute();
	const now = Date.now();
	const rows = Array.from({ length: TOTAL }, (_, i) => ({
		sessionId: `cost-${i}`,
		displayName: `cost-${i}`,
		agentType: "claude_code",
		status: "active",
		metadata: {},
		ownerUserId: OWNERS[i % OWNERS.length] as string,
		lastActivityAt: new Date(now - i * 1_000).toISOString(),
		...(i < WAITING ? { lastAgentTurnCompletedAt: new Date(now - 3_600_000).toISOString() } : {}),
		// The held ones are idle with an acknowledged turn, so only the request makes them Blocked.
		...(i >= WAITING && i < WAITING + HELD
			? {
					lastAgentTurnCompletedAt: new Date(now - 3_600_000).toISOString(),
					lastUserAcknowledgedAt: new Date(now - 1_800_000).toISOString(),
				}
			: {}),
	}));
	for (let from = 0; from < rows.length; from += 200) {
		await getDb()
			.insert(sessions)
			.values(rows.slice(from, from + 200) as never)
			.execute();
	}
	const expiresAt = new Date(now + 3_600_000).toISOString();
	await getDb()
		.insert(aiHitlRequests)
		.values(
			Array.from({ length: HELD }, (_, i) => ({
				proposalId: `p-${i}`,
				sessionId: `cost-${WAITING + i}`,
				status: "awaiting_reply",
				expiresAt,
			})),
		)
		.execute();
}, HEAVY_MS);

afterAll(async () => {
	_setOperationalCandidateCapForTest(null);
	_setAttentionStatsForTest(true);
	await getDb().delete(aiHitlRequests).execute();
	await getDb().delete(sessions).execute();
}, HEAVY_MS);

async function medianMs(work: () => Promise<unknown>): Promise<number> {
	for (let i = 0; i < WARMUPS; i++) await work();
	const times: number[] = [];
	for (let i = 0; i < RUNS; i++) {
		const start = performance.now();
		await work();
		times.push(performance.now() - start);
	}
	return times.sort((a, b) => a - b)[Math.floor(RUNS / 2)] as number;
}

function judge(label: string, measured: number, base: number) {
	console.log(
		`[attention-cost] ${label}: ${measured.toFixed(1)} ms against a base of ${base.toFixed(1)} ms`,
	);
	if (isSqliteTest) expect(measured).toBeLessThanOrEqual(FACTOR * base + SLACK_MS);
}

async function thresholds(label: string) {
	const blockedPage = await medianMs(() =>
		getSessions({ attention: "blocked", viewer: VIEWER, limit: 50 }),
	);
	const waitingPage = await medianMs(() =>
		getSessions({ operational: "waiting", viewer: VIEWER, limit: 50 }),
	);
	judge(`${label} attention=blocked page`, blockedPage, waitingPage);

	const withAttention = await medianMs(() => getStats({ viewer: VIEWER }));
	_setAttentionStatsForTest(false);
	const without = await medianMs(() => getStats({ viewer: VIEWER }));
	_setAttentionStatsForTest(true);
	judge(`${label} getStats`, withAttention, without);
}

describe("session attention cost", () => {
	test(
		"the seeded world reads as designed",
		async () => {
			const stats = await getStats({ viewer: VIEWER });
			expect(stats.operational.waiting).toBe(WAITING);
			expect(stats.attention.blocked).toBe(HELD);
			expect(stats.attention.yourTurn).toBe(WAITING);
			const page = await getSessions({ attention: "blocked", viewer: VIEWER, limit: 50 });
			expect(page.total).toBe(HELD);
		},
		HEAVY_MS,
	);

	test(
		"the attention=blocked page and getStats stay within 3x of their base plus 50 ms",
		async () => {
			await thresholds("default cap");
		},
		HEAVY_MS,
	);

	test(
		"and under a cap of 500",
		async () => {
			_setOperationalCandidateCapForTest(500);
			try {
				await thresholds("cap 500");
			} finally {
				_setOperationalCandidateCapForTest(null);
			}
		},
		HEAVY_MS,
	);

	test("four concurrent getStats calls share one scan: the statement count is one call's", async () => {
		const one = await countDbCalls(async () => {
			await getStats({ viewer: VIEWER });
		});
		const four = await countDbCalls(async () => {
			await Promise.all([1, 2, 3, 4].map(() => getStats({ viewer: VIEWER })));
		});
		expect(four).toBe(one);
	});

	test("SQLite plans the watcher lookup as a keyed search on session_id, never a table scan per session", async () => {
		if (!isSqliteTest) return;
		await executeRows(getDb(), sql`ANALYZE ai_hitl_requests`);
		const plan = await executeRows<Record<string, unknown>>(
			getDb(),
			sql`EXPLAIN QUERY PLAN SELECT ${sessions.sessionId} FROM ${sessions} WHERE ${openWatcherCondition(sql`${sessions.sessionId}`, new Date())}`,
		);
		const text = JSON.stringify(plan);
		// A database that ran the legacy init has idx_ai_hitl_requests_*; a fresh Drizzle-path install has
		// no index on this table, and SQLite builds an automatic one for the query. Either is a keyed
		// SEARCH on session_id; what must never appear is a scan of the table per session.
		expect(text).toMatch(/SEARCH ai_hitl_requests (?:EXISTS )?USING .*\(session_id=\?/);
		expect(text).not.toMatch(/SCAN ai_hitl_requests(?! USING)/);
	});

	test(
		"a larger world with a handful of open requests: counts are right and the cost stays near the base",
		async () => {
			const big = 20_000;
			const sparse = 5;
			await getDb().delete(aiHitlRequests).execute();
			await getDb().delete(sessions).execute();
			const now = Date.now();
			const stale = new Date(now - 3_600_000).toISOString();
			for (let from = 0; from < big; from += 200) {
				await getDb()
					.insert(sessions)
					.values(
						Array.from({ length: Math.min(200, big - from) }, (_, k) => {
							const i = from + k;
							return {
								sessionId: `big-${i}`,
								displayName: `big-${i}`,
								agentType: "claude_code",
								status: "active",
								metadata: {},
								ownerUserId: OWNERS[i % OWNERS.length] as string,
								lastActivityAt: new Date(now - i * 1_000).toISOString(),
								lastAgentTurnCompletedAt: stale,
								...(i < sparse
									? { lastUserAcknowledgedAt: new Date(now - 1_800_000).toISOString() }
									: {}),
							};
						}) as never,
					)
					.execute();
			}
			await getDb()
				.insert(aiHitlRequests)
				.values(
					Array.from({ length: sparse }, (_, i) => ({
						proposalId: `big-p-${i}`,
						sessionId: `big-${i}`,
						status: "awaiting_reply",
						expiresAt: new Date(now + 3_600_000).toISOString(),
					})),
				)
				.execute();
			const stats = await getStats({ viewer: VIEWER });
			expect(stats.attention.blocked).toBe(sparse);
			expect((await getSessions({ attention: "blocked", viewer: VIEWER })).total).toBe(sparse);
			const withAttention = await medianMs(() => getStats({ viewer: VIEWER }));
			_setAttentionStatsForTest(false);
			const without = await medianMs(() => getStats({ viewer: VIEWER }));
			_setAttentionStatsForTest(true);
			judge(`${big} sessions, ${sparse} requests getStats`, withAttention, without);
		},
		HEAVY_MS,
	);
});
