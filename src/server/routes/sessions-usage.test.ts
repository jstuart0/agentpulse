/** The read side of usage over the real app (AGEN-164): enrichment, the read rule, route order, the aggregate. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
	setUserRoleDirectly,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { _resetUsageAggregateCacheForTest } = await import("../services/session-usage-aggregate.js");
const { resetUsageCountersForTest } = await import("../services/session-usage-counters.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");

afterAll(async () => {
	(await import("./health.js"))._resetDbReadyForTest(false);
});
beforeAll(async () => {
	await initializeDatabase();
	(await import("./health.js")).markDbReady();
});
async function reset() {
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessionUsage);
	await getDb().delete(sessions);
	_resetUsageAggregateCacheForTest();
	resetUsageCountersForTest();
}
beforeEach(reset);
afterEach(reset);

const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
async function seed(
	id: string,
	ownerUserId: string | null,
	models: Array<[string, number, number]>,
) {
	await getDb()
		.insert(sessions)
		.values({ sessionId: id, agentType: "claude_code", cwd: "/w", ownerUserId });
	for (const [model, input, output] of models) {
		await getDb()
			.insert(sessionUsage)
			.values({
				sessionId: id,
				model,
				runKey: "thread",
				source: "claude_relay",
				inputTokens: input,
				outputTokens: output,
				estCostMicroUsd: model.startsWith("claude") ? input * 3 + output * 15 : null,
				updatedAt: now(),
			});
	}
}
const get = (path: string, key: string) =>
	app.request(`/api/v1${path}`, { headers: bearerHeaders(key) });

async function team() {
	await setStoredMode("team");
	const me = await seedLocalUser("usage-me");
	const other = await seedLocalUser("usage-other");
	const admin = await seedLocalUser("usage-admin");
	await setUserRoleDirectly(admin.id, "admin");
	return {
		me,
		other,
		meKey: await seedKey("usage-me-key", ["manage"], me.id),
		adminKey: await seedKey("usage-admin-key", ["manage"], admin.id),
		observeKey: await seedKey("usage-observe-key", ["observe"], me.id),
	};
}

describe("solo", () => {
	test("list, card and detail carry usage; the detail carries the full summary", async () => {
		const key = await seedKey("usage-solo", ["manage"]);
		await seed("s1", null, [
			["claude-sonnet-5", 1000, 100],
			["mystery", 50, 5],
		]);
		const list = (await (await get("/sessions", key.key)).json()) as {
			sessions: Array<{ sessionId: string; usage?: Record<string, unknown> }>;
		};
		const row = list.sessions.find((s) => s.sessionId === "s1");
		expect(row?.usage).toMatchObject({ totalTokens: 1155, costLowerBound: true });
		const card = (await (await get("/sessions?view=card", key.key)).json()) as typeof list;
		expect(card.sessions.find((s) => s.sessionId === "s1")?.usage).toBeDefined();
		const detail = (await (await get("/sessions/s1", key.key)).json()) as {
			session: { usage?: Record<string, unknown> };
		};
		expect(detail.session.usage).toMatchObject({
			inputTokens: 1050,
			outputTokens: 105,
			unpricedTokens: 55,
			models: expect.any(Array),
		});
	});
	test("a session with no usage rows has no usage field", async () => {
		const key = await seedKey("usage-solo", ["manage"]);
		await getDb().insert(sessions).values({ sessionId: "bare", agentType: "claude_code" });
		const detail = (await (await get("/sessions/bare", key.key)).json()) as {
			session: Record<string, unknown>;
		};
		expect("usage" in detail.session).toBe(false);
	});
});

describe("route order", () => {
	test("GET /sessions/usage is the aggregate, not a session called usage", async () => {
		const key = await seedKey("usage-solo", ["observe"]);
		await seed("a1", null, [["claude-sonnet-5", 1_000_000, 0]]);
		const res = await get("/sessions/usage", key.key);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ownerScope?: unknown;
			totals: { totalTokens: number; estCostUsd: number | null };
		};
		expect(body.ownerScope).toBeDefined();
		expect(body.totals.totalTokens).toBe(1_000_000);
		expect(body.totals.estCostUsd).toBe(3);
	});
});

describe("team mode read rule", () => {
	test("a member sees their own and unowned usage, never another owner's, on every read", async () => {
		const w = await team();
		await seed("mine", w.me.id, [["claude-sonnet-5", 10, 1]]);
		await seed("unowned", null, [["claude-sonnet-5", 20, 1]]);
		await seed("theirs", w.other.id, [["claude-sonnet-5", 30, 1]]);
		const list = (await (await get("/sessions", w.meKey.key)).json()) as {
			sessions: Array<{ sessionId: string; usage?: unknown }>;
		};
		const seen = Object.fromEntries(list.sessions.map((s) => [s.sessionId, s.usage !== undefined]));
		expect(seen.mine).toBe(true);
		expect(seen.unowned).toBe(true);
		expect(seen.theirs ?? false).toBe(false);
		expect((await get("/sessions/mine/usage", w.meKey.key)).status).toBe(200);
		expect((await get("/sessions/theirs/usage", w.meKey.key)).status).toBe(404);
		const agg = (await (await get("/sessions/usage", w.meKey.key)).json()) as {
			totals: { totalTokens: number };
		};
		expect(agg.totals.totalTokens).toBe(10 + 1 + 20 + 1);
		const adminAgg = (await (await get("/sessions/usage?owner=all", w.adminKey.key)).json()) as {
			totals: { totalTokens: number };
		};
		expect(adminAgg.totals.totalTokens).toBe(10 + 1 + 20 + 1 + 30 + 1);
	});
	test("DELETE is an admin's: a member and an observe key get 403, an admin clears the rows", async () => {
		const w = await team();
		await seed("mine", w.me.id, [["claude-sonnet-5", 10, 1]]);
		const del = (key: string) =>
			app.request("/api/v1/sessions/mine/usage", { method: "DELETE", headers: bearerHeaders(key) });
		expect((await del(w.meKey.key)).status).toBe(403);
		expect((await del(w.observeKey.key)).status).toBe(403);
		expect((await del(w.adminKey.key)).status).toBe(200);
		expect((await getDb().select().from(sessionUsage)).length).toBe(0);
	});
	test("an observe key reads usage", async () => {
		const w = await team();
		await seed("mine", w.me.id, [["claude-sonnet-5", 10, 1]]);
		expect((await get("/sessions/mine/usage", w.observeKey.key)).status).toBe(200);
	});
});

describe("aggregate", () => {
	test("bounds the model list at 20 and folds the rest into other, and a cached call reads nothing", async () => {
		const key = await seedKey("usage-solo", ["observe"]);
		const models: Array<[string, number, number]> = Array.from({ length: 23 }, (_, i) => [
			`m${String(i).padStart(2, "0")}`,
			100 + i,
			0,
		]);
		await seed("many", null, models);
		const first = (await (await get("/sessions/usage", key.key)).json()) as {
			byModel: unknown[];
			other?: { sessions: number; totalTokens: number };
			totals: { totalTokens: number; unpricedTokens: number };
		};
		expect(first.byModel.length).toBe(20);
		expect(first.other?.sessions).toBe(1);
		const total = models.reduce((a, m) => a + m[1], 0);
		expect(first.totals.totalTokens).toBe(total);
		expect(first.totals.unpricedTokens).toBe(total);
		const authOnly = await countDbCalls(async () => {
			await get("/auth/me", key.key);
		});
		const cached = await countDbCalls(async () => {
			await get("/sessions/usage", key.key);
		});
		// A cached answer costs what authenticating costs, and the actor's mode and role lookups.
		expect(cached - authOnly).toBeLessThanOrEqual(2);
	});
	test("a bad days or group_by is a 400, and the owner echo is present", async () => {
		const key = await seedKey("usage-solo", ["observe"]);
		expect((await get("/sessions/usage?days=0", key.key)).status).toBe(400);
		expect((await get("/sessions/usage?group_by=host", key.key)).status).toBe(400);
		const ok = (await (await get("/sessions/usage?owner=all", key.key)).json()) as {
			ownerScope: { kind: string };
		};
		expect(ok.ownerScope.kind).toBe("all");
	});
});
