/** POST /api/v1/hooks/usage: auth, limits, attribution (Decision 21), the quiet refusals and statement budgets. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage, managedSessions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { config } = await import("../config.js");
const { _resetUsageLimitersForTest } = await import("./ingest.js");
const { getIngestUsageCounters, resetUsageCountersForTest } = await import(
	"../services/session-usage-counters.js"
);
const { countDbCalls } = await import("../test-utils/db-call-counter.js");

afterAll(async () => {
	(await import("../routes/health.js"))._resetDbReadyForTest(false);
});
beforeAll(async () => {
	await initializeDatabase();
	(await import("../routes/health.js")).markDbReady();
});
async function reset() {
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessionUsage);
	await getDb().delete(managedSessions);
	await getDb().delete(sessions);
	_resetUsageLimitersForTest();
	resetUsageCountersForTest();
}
beforeEach(reset);
afterEach(reset);

const ENTRY = { model: "gpt-5.5", runKey: "thread", input: 1000, cachedInput: 400, output: 200 };
const usageBody = (sessionId: string, over: Record<string, unknown> = {}) => ({
	session_id: sessionId,
	usage: {
		v: 1,
		agent: "codex_cli",
		accounting: "openai",
		merge: "cumulative",
		models: [ENTRY],
		...over,
	},
});
function post(key: string, body: unknown, origin: string | null = "codex-observer") {
	const h = bearerHeaders(key, { "Content-Type": "application/json" });
	if (origin) h.set("X-AgentPulse-Origin", origin);
	return app.request("/api/v1/hooks/usage", {
		method: "POST",
		headers: h,
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}
async function seedSession(id: string, over: Record<string, unknown> = {}) {
	await getDb()
		.insert(sessions)
		.values({ sessionId: id, agentType: "codex_cli", cwd: "/w", ...over });
}
const rows = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

describe("auth and limits", () => {
	test("no key is 401 and an ingest-less key is 403", async () => {
		const res = await app.request("/api/v1/hooks/usage", { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
		const k = await seedKey("usage-observe", ["observe"]);
		expect((await post(k.key, usageBody("x"))).status).toBe(403);
	});
	test("a 16 KiB+ body is 413, and the per-session limit answers 429 with Retry-After", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("lim-1");
		const big = await post(k.key, `{"pad":"${"x".repeat(17 * 1024)}"}`);
		expect(big.status).toBe(413);
		for (let i = 0; i < 6; i++) expect((await post(k.key, usageBody("lim-1"))).status).toBe(200);
		const limited = await post(k.key, usageBody("lim-1"));
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(getIngestUsageCounters().sessionRateLimited).toBe(1);
	});
});

describe("answers", () => {
	test("a recorded report is 200 recorded:1, and a smaller resend changes nothing", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("ok-1");
		const res = await post(k.key, usageBody("ok-1"));
		expect(await res.json()).toEqual({ ok: true, recorded: 1, retry: false });
		const row = (await rows("ok-1"))[0];
		expect([row?.inputTokens, row?.cacheReadTokens, row?.outputTokens, row?.source]).toEqual([
			600,
			400,
			200,
			"codex_observer",
		]);
		await post(k.key, usageBody("ok-1", { models: [{ ...ENTRY, input: 10, cachedInput: 0 }] }));
		expect((await rows("ok-1"))[0]?.inputTokens).toBe(600);
	});
	test("an unknown session is retry:true; invalid bodies are quiet 200s", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		expect(await (await post(k.key, usageBody("nope"))).json()).toEqual({
			ok: true,
			recorded: 0,
			retry: true,
		});
		expect(await (await post(k.key, "not json")).json()).toEqual({
			ok: true,
			recorded: 0,
			retry: false,
		});
		expect(await (await post(k.key, { session_id: "x" })).json()).toMatchObject({ recorded: 0 });
		expect(getIngestUsageCounters().invalidBody).toBe(2);
	});
	test("a fork, a managed session, a non-observer origin and a non-codex report store nothing", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("fork-1", { metadata: { forkedFromSessionId: "src" } });
		await seedSession("man-1");
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: "man-1", launchRequestId: "l", supervisorId: "h" });
		await seedSession("plain-1");
		await post(k.key, usageBody("fork-1"));
		await post(k.key, usageBody("man-1"));
		await post(k.key, usageBody("plain-1"), null);
		await post(k.key, usageBody("plain-1", { agent: "claude_code", accounting: "anthropic" }));
		for (const id of ["fork-1", "man-1", "plain-1"]) expect(await rows(id)).toEqual([]);
		const c = getIngestUsageCounters();
		expect([c.fork, c.managed, c.agentNotAccepted]).toEqual([1, 1, 2]);
	});
});

describe("the relay's Claude report", () => {
	const claude = (id: string, over: Record<string, unknown> = {}) =>
		usageBody(id, {
			agent: "claude_code",
			accounting: "anthropic",
			merge: "cumulative",
			models: [
				{ model: "claude-haiku-5-5", runKey: "transcript", input: 10, cachedInput: 5, output: 20 },
			],
			...over,
		});

	test("relay: a claude_code report with no observer origin is stored as claude_relay and max-merges", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("cl-1", { agentType: "claude_code" });
		const first = await post(k.key, claude("cl-1"), null);
		expect(await first.json()).toMatchObject({ ok: true, recorded: 1, retry: false });
		const [row] = await rows("cl-1");
		expect(row).toMatchObject({ source: "claude_relay", outputTokens: 20, runKey: "transcript" });
		await post(
			k.key,
			claude("cl-1", {
				models: [{ model: "claude-haiku-5-5", runKey: "transcript", input: 3, output: 5 }],
			}),
			null,
		);
		expect((await rows("cl-1"))[0]?.outputTokens).toBe(20);
	});

	test("relay: still refused for a managed or fork session, a Codex row, the observer origin and another run key", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("cl-fork", {
			agentType: "claude_code",
			metadata: { forkedFromSessionId: "src" },
		});
		await seedSession("cl-man", { agentType: "claude_code" });
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: "cl-man", launchRequestId: "l", supervisorId: "h" });
		await seedSession("cl-codex");
		await seedSession("cl-key", { agentType: "claude_code" });
		await post(k.key, claude("cl-fork"), null);
		await post(k.key, claude("cl-man"), null);
		await post(k.key, claude("cl-codex"), null);
		await post(k.key, claude("cl-key"));
		await post(
			k.key,
			claude("cl-key", {
				models: [{ model: "claude-haiku-5-5", runKey: "other", input: 1, output: 1 }],
			}),
			null,
		);
		for (const id of ["cl-fork", "cl-man", "cl-codex", "cl-key"])
			expect(await rows(id)).toEqual([]);
	});
});

describe("answers and refusals", () => {
	test("an answer carries exactly ok, recorded and retry", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("shape-1");
		const answer = (await (await post(k.key, usageBody("shape-1"))).json()) as Record<
			string,
			unknown
		>;
		expect(Object.keys(answer).sort()).toEqual(["ok", "recorded", "retry"]);
	});
	test("503 with Retry-After while the server is shutting down, and nothing stored", async () => {
		const drain = await import("../drain-state.js");
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("down-1");
		drain.setShuttingDown("test");
		try {
			const res = await post(k.key, usageBody("down-1"));
			expect(res.status).toBe(503);
			expect(res.headers.get("Retry-After")).toBe("5");
		} finally {
			drain._resetDrainStateForTest();
		}
		expect(await rows("down-1")).toEqual([]);
	});
	test("solo: different keys write one session's usage, and a session with no recorded key takes any", async () => {
		const a = await seedKey("usage-a", ["ingest"]);
		const b = await seedKey("usage-b", ["ingest"]);
		await seedSession("solo-1", { ingestKeyId: a.id });
		await seedSession("solo-2", { ingestKeyId: null });
		expect(
			((await (await post(b.key, usageBody("solo-1"))).json()) as { recorded: number }).recorded,
		).toBe(1);
		expect(
			((await (await post(a.key, usageBody("solo-2"))).json()) as { recorded: number }).recorded,
		).toBe(1);
	});
	test("a run key other than the observer's is refused", async () => {
		const k = await seedKey("usage-ingest", ["ingest"]);
		await seedSession("rk-1");
		await post(k.key, usageBody("rk-1", { models: [{ ...ENTRY, runKey: "other" }] }));
		expect(await rows("rk-1")).toEqual([]);
		expect(getIngestUsageCounters().agentNotAccepted).toBe(1);
	});
	test("team: a stranger's key on an unowned session, and on an unknown one, get the same answer; nothing stored", async () => {
		await setStoredMode("team");
		const owner = await seedLocalUser("usage-uo");
		const stranger = await seedLocalUser("usage-us");
		const ownerKey = await seedKey("usage-uo-key", ["ingest"], owner.id);
		const strangerKey = await seedKey("usage-us-key", ["ingest"], stranger.id);
		await seedSession("un-1", { ownerUserId: null, ingestKeyId: ownerKey.id });
		await seedSession("fk-1", {
			ownerUserId: null,
			ingestKeyId: ownerKey.id,
			metadata: { forkedFromSessionId: "x" },
		});
		const poisoned = await (await post(strangerKey.key, usageBody("un-1"))).json();
		const unknown = await (await post(strangerKey.key, usageBody("nope"))).json();
		const fork = await (await post(strangerKey.key, usageBody("fk-1"))).json();
		expect(poisoned).toEqual(unknown);
		expect(fork).toEqual(unknown);
		expect(await rows("un-1")).toEqual([]);
		expect(
			((await (await post(ownerKey.key, usageBody("un-1"))).json()) as { recorded: number })
				.recorded,
		).toBe(1);
	});
	test("a row that carries no owner field is judged foreign, never unowned", async () => {
		const { judgeUsageWrite } = await import("../services/authorization.js");
		const row = { sessionId: "x", ingestKeyId: null } as unknown as Parameters<
			typeof judgeUsageWrite
		>[0];
		expect(await judgeUsageWrite(row, { ownerUserId: null, ingestKeyId: "k" })).toBe("drop");
	});
});

describe("team mode attribution", () => {
	test("an owned session takes its owner's key and its recorded key, not a stranger's or an unrelated service key", async () => {
		await setStoredMode("team");
		const owner = await seedLocalUser("usage-owner");
		const stranger = await seedLocalUser("usage-stranger");
		const ownerKey = await seedKey("usage-owner-key", ["ingest"], owner.id);
		const strangerKey = await seedKey("usage-stranger-key", ["ingest"], stranger.id);
		const serviceKey = await seedKey("usage-service", ["ingest"]);
		await seedSession("team-1", { ownerUserId: owner.id, ingestKeyId: null });
		await post(strangerKey.key, usageBody("team-1"));
		await post(serviceKey.key, usageBody("team-1"));
		expect(await rows("team-1")).toEqual([]);
		expect(getIngestUsageCounters().foreignKey).toBe(2);
		await post(ownerKey.key, usageBody("team-1"));
		expect((await rows("team-1")).length).toBe(1);
		await seedSession("team-2", { ownerUserId: owner.id, ingestKeyId: serviceKey.id });
		await post(serviceKey.key, usageBody("team-2"));
		expect((await rows("team-2")).length).toBe(1);
	});
});
