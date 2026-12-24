/** The uncached aggregate at scale (AGEN-164, review C9). Runs under `bun run test:slow` only. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";

const SLOW = process.env.AGENTPULSE_SLOW_TESTS === "1";
const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage } = await import("../db/schema/index.js");
const agg = await import("./session-usage-aggregate.js");

const SESSIONS = 10_000;
const MODELS = 6;

beforeAll(async () => {
	if (!SLOW) return;
	await initializeDatabase();
	const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
	for (let from = 0; from < SESSIONS; from += 500) {
		const ids = Array.from({ length: 500 }, (_, i) => `slow-${from + i}`);
		await getDb()
			.insert(sessions)
			.values(
				ids.map((sessionId) => ({ sessionId, agentType: "codex_cli", displayName: sessionId })),
			);
		await getDb()
			.insert(sessionUsage)
			.values(
				ids.flatMap((sessionId, i) =>
					Array.from({ length: 2 }, (_, m) => ({
						sessionId,
						model: `model-${(from + i + m) % MODELS}`,
						runKey: "thread",
						source: "codex_observer",
						inputTokens: 1000 + i,
						outputTokens: 10,
						estCostMicroUsd: 1000 + ((from + i) % 997),
						updatedAt: stamp,
					})),
				),
			);
	}
}, 180_000);
afterAll(async () => {
	if (!SLOW) return;
	await getDb().delete(sessionUsage);
	await getDb().delete(sessions);
}, 60_000);

describe("aggregate at 10,000 sessions", () => {
	test.skipIf(!SLOW)("an uncached solo overview answers in under 100 ms", async () => {
		const q = {
			actor: {
				userId: null,
				label: "anonymous" as const,
				mode: "solo" as const,
				role: "admin" as const,
			},
			owner: undefined,
			host: undefined,
			days: 30,
			ownerEcho: "all",
			hostEcho: "all",
		};
		agg._resetUsageAggregateCacheForTest();
		await agg.getUsageAggregate(q);
		agg._resetUsageAggregateCacheForTest();
		const started = performance.now();
		const body = await agg.getUsageAggregate(q);
		const ms = performance.now() - started;
		expect(body.totals.sessions).toBe(SESSIONS);
		expect(body.topSessions.length).toBe(10);
		expect(ms).toBeLessThan(100);
	});
});
