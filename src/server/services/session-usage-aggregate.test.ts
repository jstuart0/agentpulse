/** The aggregate's cache and its degraded fallback (AGEN-164, Decision 19). */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import type { Actor } from "../auth/actor.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage } = await import("../db/schema/index.js");
const agg = await import("./session-usage-aggregate.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");
const { getIngestUsageCounters, resetUsageCountersForTest } = await import(
	"./session-usage-counters.js"
);

beforeAll(() => initializeDatabase());
afterEach(async () => {
	agg._setUsageAggregateClockForTest(null);
	agg._resetUsageAggregateCacheForTest();
	resetUsageCountersForTest();
	await getDb().delete(sessionUsage);
	await getDb().delete(sessions);
});

const actor: Actor = { userId: null, label: "anonymous", mode: "solo", role: "admin" };
const query = {
	actor,
	owner: undefined,
	host: undefined,
	days: 30,
	ownerEcho: "all",
	hostEcho: "all",
};

describe("cache", () => {
	test("fresh for 150 s with no statement, stale for 150 s more, then recomputed", async () => {
		let t = Date.now();
		agg._setUsageAggregateClockForTest(() => t);
		await getDb().insert(sessions).values({ sessionId: "c1", agentType: "codex_cli" });
		const stamp = new Date(t).toISOString().slice(0, 19).replace("T", " ");
		await getDb().insert(sessionUsage).values({
			sessionId: "c1",
			model: "m",
			runKey: "thread",
			source: "codex_observer",
			inputTokens: 5,
			updatedAt: stamp,
		});
		const first = await agg.getUsageAggregate(query);
		expect(first.totals.totalTokens).toBe(5);
		expect(
			await countDbCalls(async () => {
				await agg.getUsageAggregate(query);
			}),
		).toBe(0);
		t += 160_000;
		const stale = await agg.getUsageAggregate(query);
		expect(stale.totals.totalTokens).toBe(5);
		await new Promise((r) => setTimeout(r, 50));
		t += 400_000;
		await getDb()
			.update(sessionUsage)
			.set({ inputTokens: 9, updatedAt: new Date(t).toISOString().slice(0, 19).replace("T", " ") });
		const fresh = await agg.getUsageAggregate(query);
		expect(fresh.totals.totalTokens).toBe(9);
	});
	test("a member's answer is never served to another visibility class", async () => {
		await getDb()
			.insert(sessions)
			.values({ sessionId: "c2", agentType: "codex_cli", ownerUserId: "u-x" });
		await getDb()
			.insert(sessionUsage)
			.values({
				sessionId: "c2",
				model: "m",
				runKey: "thread",
				source: "codex_observer",
				inputTokens: 7,
				updatedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
			});
		const team = (userId: string, role: "admin" | "member"): typeof query => ({
			...query,
			actor: { userId, label: "user", mode: "team", role },
		});
		expect((await agg.getUsageAggregate(team("u-y", "member"))).totals.totalTokens).toBe(0);
		expect((await agg.getUsageAggregate(team("u-z", "admin"))).totals.totalTokens).toBe(7);
		expect((await agg.getUsageAggregate(team("u-y", "member"))).totals.totalTokens).toBe(0);
	});
});

describe("degraded", () => {
	test("a database error answers an empty degraded body, counted, cached only briefly", async () => {
		let t = Date.now();
		agg._setUsageAggregateClockForTest(() => t);
		agg._setUsageAggregateComputeHookForTest(() => {
			throw new Error("db down");
		});
		try {
			const body = await agg.getUsageAggregate(query);
			expect(body.degraded).toBe(true);
			expect(body.totals.totalTokens).toBe(0);
			expect(getIngestUsageCounters().aggregateDegraded).toBe(1);
		} finally {
			agg._setUsageAggregateComputeHookForTest(null);
		}
		t += 11_000;
		const healed = await agg.getUsageAggregate(query);
		expect(healed.degraded).toBeUndefined();
	});
});
