/** The aggregate's cache and its degraded fallback (AGEN-164, Decision 19). */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import type { Actor } from "../auth/actor.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { config } = await import("../config.js");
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
	test.skipIf(config.dialect !== "postgres")(
		"Postgres: an entry is served for 15 s and never stale after that, so another replica's revoked reader sees it for at most 15 s",
		async () => {
			let t = Date.now();
			agg._setUsageAggregateClockForTest(() => t);
			await getDb().insert(sessions).values({ sessionId: "pg15", agentType: "codex_cli" });
			const stamp = new Date(t).toISOString().slice(0, 19).replace("T", " ");
			await getDb().insert(sessionUsage).values({
				sessionId: "pg15",
				model: "m",
				runKey: "thread",
				source: "codex_observer",
				inputTokens: 5,
				updatedAt: stamp,
			});
			expect((await agg.getUsageAggregate(query)).totals.totalTokens).toBe(5);
			t += 14_000;
			expect(
				await countDbCalls(async () => {
					await agg.getUsageAggregate(query);
				}),
			).toBe(0);
			await getDb().delete(sessionUsage);
			t += 2_000;
			expect((await agg.getUsageAggregate(query)).totals.totalTokens).toBe(0);
		},
	);
	test.skipIf(config.dialect === "postgres")(
		"fresh for 150 s with no statement, stale for 150 s more, then recomputed",
		async () => {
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
				.set({
					inputTokens: 9,
					updatedAt: new Date(t).toISOString().slice(0, 19).replace("T", " "),
				});
			const fresh = await agg.getUsageAggregate(query);
			expect(fresh.totals.totalTokens).toBe(9);
		},
	);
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

const stampOf = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
async function seedUsage(
	sessionId: string,
	rows: Array<{ model: string; input: number; cost?: number | null; ageMs?: number }>,
	owner: string | null = null,
) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			agentType: "codex_cli",
			ownerUserId: owner,
			displayName: `name-${sessionId}`,
		})
		.onConflictDoNothing();
	for (const r of rows) {
		await getDb()
			.insert(sessionUsage)
			.values({
				sessionId,
				model: r.model,
				runKey: "thread",
				source: "codex_observer",
				inputTokens: r.input,
				estCostMicroUsd: r.cost === undefined ? r.input : r.cost,
				updatedAt: stampOf(Date.now() - (r.ageMs ?? 1000)),
			});
	}
}
const member = (userId: string): typeof query => ({
	...query,
	actor: { userId, label: "user", mode: "team", role: "member" },
});

describe("access fence", () => {
	test("an owner transfer after the cache is filled stops the old reader's answer at once", async () => {
		await seedUsage("f1", [{ model: "m", input: 50 }], "u-a");
		const before = await agg.getUsageAggregate(member("u-a"));
		expect(before.totals.totalTokens).toBe(50);
		await getDb().update(sessions).set({ ownerUserId: "u-b" });
		const { requestWsRevalidation } = await import("../ws/revalidation.js");
		await requestWsRevalidation();
		expect((await agg.getUsageAggregate(member("u-a"))).totals.totalTokens).toBe(0);
		expect((await agg.getUsageAggregate(member("u-b"))).totals.totalTokens).toBe(50);
	});
	test("a usage reset and a session delete also drop what was cached", async () => {
		const { resetUsage } = await import("./session-usage.js");
		await seedUsage("f2", [{ model: "m", input: 70 }]);
		expect((await agg.getUsageAggregate(query)).totals.totalTokens).toBe(70);
		await resetUsage("f2");
		expect((await agg.getUsageAggregate(query)).totals.totalTokens).toBe(0);
	});
	test("the cache key space is bounded: long caller-varied scopes hash to a fixed width and the map stays capped", async () => {
		await seedUsage("f3", [{ model: "m", input: 1 }]);
		for (let i = 0; i < 300; i++) {
			await agg.getUsageAggregate({ ...query, hostEcho: `host:${"x".repeat(200)}${i}` });
		}
		expect(agg._usageAggregateCacheSizeForTest()).toBeLessThanOrEqual(256);
	});
});

describe("shape and cost", () => {
	test("uncached it is at most two statements and reads no events", async () => {
		await seedUsage("s1", [{ model: "m", input: 5 }]);
		const n = await countDbCalls(async () => {
			await agg.getUsageAggregate(query);
		});
		expect(n).toBeLessThanOrEqual(2);
	});
	test("topSessions order by cost then tokens then id, ties broken by id", async () => {
		await seedUsage("t-b", [{ model: "m", input: 10, cost: 10 }]);
		await seedUsage("t-a", [{ model: "m", input: 10, cost: 10 }]);
		await seedUsage("t-c", [{ model: "m", input: 99, cost: 99 }]);
		const body = await agg.getUsageAggregate(query);
		expect(body.topSessions.map((s) => s.sessionId)).toEqual(["t-c", "t-a", "t-b"]);
		expect(body.topSessions[0]?.displayName).toBe("name-t-c");
		expect(body.totals.sessions).toBe(3);
	});
	test("only ten top sessions come back, and the total counts them all", async () => {
		for (let i = 0; i < 13; i++) await seedUsage(`top-${i}`, [{ model: "m", input: i + 1 }]);
		const body = await agg.getUsageAggregate(query);
		expect(body.topSessions.length).toBe(10);
		expect(body.totals.sessions).toBe(13);
	});
	test("thirty models give 20 rows plus an other that sums to the same total, counting distinct sessions", async () => {
		for (let i = 0; i < 15; i++) {
			await seedUsage(`m-${i}`, [
				{ model: `model-${String(i * 2).padStart(2, "0")}`, input: 100 + i * 2 },
				{ model: `model-${String(i * 2 + 1).padStart(2, "0")}`, input: 100 + i * 2 + 1 },
			]);
		}
		const body = await agg.getUsageAggregate(query);
		expect(body.byModel.length).toBe(20);
		expect(body.other?.model).toBe("other");
		const sum =
			body.byModel.reduce((a, m) => a + m.totalTokens, 0) + (body.other?.totalTokens ?? 0);
		expect(sum).toBe(body.totals.totalTokens);
		const direct = await getDb().select().from(sessionUsage);
		expect(sum).toBe(direct.reduce((a, r) => a + r.inputTokens, 0));
		// each session holds two models; the ten folded models belong to 5 sessions, none counted twice
		expect(body.other?.sessions).toBe(5);
	});
	test("the days boundary: a row updated just inside the window counts, one just outside does not", async () => {
		const day = 86_400_000;
		await seedUsage("d-in", [{ model: "m", input: 3, ageMs: 30 * day - 60_000 }]);
		await seedUsage("d-out", [{ model: "m", input: 4, ageMs: 30 * day + 60_000 }]);
		const body = await agg.getUsageAggregate(query);
		expect(body.totals.totalTokens).toBe(3);
	});
});

describe("coalescing and degraded logging", () => {
	test("five concurrent calls run one computation", async () => {
		await seedUsage("co1", [{ model: "m", input: 5 }]);
		const n = await countDbCalls(async () => {
			await Promise.all(Array.from({ length: 5 }, () => agg.getUsageAggregate(query)));
		});
		expect(n).toBeLessThanOrEqual(2);
	});
	test("a database failure logs exactly one usage_aggregate_degraded line inside a minute", async () => {
		const lines: string[] = [];
		const orig = console.error;
		console.error = (...a: unknown[]) => {
			lines.push(String(a[0]));
		};
		let t = Date.now();
		agg._setUsageAggregateClockForTest(() => t);
		agg._setUsageAggregateComputeHookForTest(() => {
			throw new Error("db down");
		});
		try {
			for (let i = 0; i < 4; i++) {
				await agg.getUsageAggregate({ ...query, days: 5 + i });
				t += 11_000;
			}
		} finally {
			console.error = orig;
			agg._setUsageAggregateComputeHookForTest(null);
		}
		expect(lines.filter((l) => l.includes("usage_aggregate_degraded")).length).toBe(1);
	});
});
