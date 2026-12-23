/** The write service against the real database (SQLite by default, Postgres under AGENTPULSE_TEST_BACKEND=postgres). */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import "../db/__test_db.js";
import { USAGE_COUNTER_MAX, parseUsageReport } from "../../shared/agent-usage.js";
import type { UsageSource } from "../../shared/agent-usage.js";
import type { Actor } from "../auth/actor.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage, sessionUsageRuns, managedSessions } = await import(
	"../db/schema/index.js"
);
const svc = await import("./session-usage.js");
const { isCleanIngestName } = await import("./ingest-redaction.js");
const { getIngestUsageCounters, resetUsageCountersForTest } = await import(
	"./session-usage-counters.js"
);

beforeAll(() => initializeDatabase());

const made: string[] = [];
let n = 0;
async function seed(agentType = "codex_cli"): Promise<string> {
	const sessionId = `usage-${++n}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType, cwd: "/w" });
	return sessionId;
}
afterEach(() => {
	svc._setBeforeUsageTransactionHookForTest(null);
	svc._setAfterReceiptHookForTest(null);
	svc._setAfterRecheckHookForTest(null);
	resetUsageCountersForTest();
});
afterAll(async () => {
	if (made.length) await getDb().delete(sessions).where(inArray(sessions.sessionId, made));
});

const NOW = Date.now();
type E = Record<string, unknown>;
function parsed(models: E[], over: E = {}) {
	const r = parseUsageReport(
		{ v: 1, agent: "codex_cli", accounting: "openai", merge: "cumulative", models, ...over },
		NOW,
		isCleanIngestName,
	);
	if (!("report" in r)) throw new Error(`refused: ${r.refused}`);
	return r.report;
}
const ent = (o: E = {}): E => ({
	model: "gpt-5.5",
	runKey: "thread",
	input: 100,
	output: 10,
	...o,
});
const ING = { kind: "ingest", judgedOwnerUserId: null, judgedIngestKeyId: null } as const;
function rec(
	sessionId: string,
	models: E[],
	over: E = {},
	source: UsageSource = "codex_observer",
	at = NOW,
) {
	return svc.recordUsage({
		sessionId,
		source,
		report: parsed(models, over),
		nowMs: at,
		attribution: ING,
	});
}
const rowsOf = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

describe("recordUsage: cumulative", () => {
	test("max-merge never lowers a counter", async () => {
		const id = await seed();
		await rec(id, [ent({ input: 500, output: 50 })]);
		await rec(id, [ent({ input: 100, output: 90 })]);
		const [row] = await rowsOf(id);
		expect([row?.inputTokens, row?.outputTokens]).toEqual([500, 90]);
	});
	test("context comes from the newer observed_at, and on equal observed_at the incoming report wins", async () => {
		const id = await seed();
		const t = (ms: number) => new Date(NOW - ms).toISOString();
		await rec(id, [ent({ contextTokens: 10, contextWindow: 100 })], { observedAt: t(1000) });
		await rec(id, [ent({ contextTokens: 99 })], { observedAt: t(5000) });
		expect((await rowsOf(id))[0]?.contextTokens).toBe(10);
		await rec(id, [ent({ contextTokens: 20 })], { observedAt: t(1000) });
		expect((await rowsOf(id))[0]?.contextTokens).toBe(20);
		await rec(id, [ent({ contextTokens: 30 })], { observedAt: t(100) });
		const row = (await rowsOf(id))[0];
		expect([row?.contextTokens, row?.contextWindow]).toEqual([30, 100]);
	});
	test("a value in storage is never replaced by null, a null takes a value", async () => {
		const id = await seed();
		await rec(id, [ent({ contextWindow: 272000 })]);
		await rec(id, [ent({ contextTokens: 5 })], { observedAt: new Date(NOW + 1000).toISOString() });
		const row = (await rowsOf(id))[0];
		expect([row?.contextTokens, row?.contextWindow]).toEqual([5, 272000]);
	});
	test("cost is recomputed after a merge", async () => {
		const id = await seed("claude_code");
		const a = { v: 1, agent: "claude_code", accounting: "anthropic" };
		await rec(
			id,
			[ent({ model: "claude-sonnet-5", input: 1_000_000, output: 0 })],
			a,
			"claude_relay",
		);
		expect((await rowsOf(id))[0]?.estCostMicroUsd).toBe(2_000_000);
		await rec(
			id,
			[ent({ model: "claude-sonnet-5", input: 2_000_000, output: 0 })],
			a,
			"claude_relay",
		);
		expect((await rowsOf(id))[0]?.estCostMicroUsd).toBe(4_000_000);
		await rec(id, [ent({ model: "gpt-5.5" })]);
		expect((await rowsOf(id)).find((r) => r.model === "gpt-5.5")?.estCostMicroUsd).toBeNull();
	});
	test("source conflict: the same family moves source, another family is dropped", async () => {
		const id = await seed();
		await rec(id, [ent()]);
		await rec(id, [ent({ input: 200 })], {}, "codex_managed");
		expect((await rowsOf(id))[0]?.source).toBe("codex_managed");
		const cid = await seed("claude_code");
		const a = { agent: "claude_code", accounting: "anthropic" };
		await rec(cid, [ent({ model: "m", runKey: "k" })], a, "claude_relay");
		await rec(cid, [ent({ model: "m", runKey: "k", input: 999 })], a, "claude_stream");
		const row = (await rowsOf(cid))[0];
		expect([row?.source, row?.inputTokens]).toEqual(["claude_relay", 100]);
		expect(getIngestUsageCounters().sourceConflict).toBe(1);
	});
	test("the 16-model and 32-row caps drop what is over, counted", async () => {
		const id = await seed();
		for (let i = 0; i < 18; i++) await rec(id, [ent({ model: `m${i}` })]);
		expect((await rowsOf(id)).length).toBe(16);
		expect(getIngestUsageCounters().capDropped).toBe(2);
		const id2 = await seed();
		for (let i = 0; i < 4; i++) {
			await rec(id2, [
				ent({ model: "a", runKey: `r${i}a` }),
				ent({ model: "b", runKey: `r${i}b` }),
			]);
		}
		for (let i = 4; i < 20; i++) {
			await rec(id2, [
				ent({ model: "a", runKey: `r${i}a` }),
				ent({ model: "b", runKey: `r${i}b` }),
			]);
		}
		expect((await rowsOf(id2)).length).toBe(32);
	});
});

describe("recordUsage: additive", () => {
	const add = (o: E = {}) => ({
		merge: "additive",
		agent: "claude_code",
		accounting: "anthropic",
		...o,
	});
	const aent = (runKey: string, o: E = {}) =>
		ent({ model: "claude-haiku-5-5", runKey, input: 10, output: 5, ...o });
	test("a replay is a no-op and 40 distinct prompts stay one row per model", async () => {
		const id = await seed("claude_code");
		for (let i = 0; i < 40; i++) await rec(id, [aent(`act-${i}`)], add(), "claude_headless");
		const replay = await rec(id, [aent("act-3")], add(), "claude_headless");
		expect(replay.status).toBe("replay");
		const rows = await rowsOf(id);
		expect(rows.length).toBe(1);
		expect([rows[0]?.runKey, rows[0]?.inputTokens, rows[0]?.outputTokens]).toEqual([
			"~additive",
			400,
			200,
		]);
		const receipts = await getDb()
			.select()
			.from(sessionUsageRuns)
			.where(eq(sessionUsageRuns.sessionId, id));
		expect(receipts.length).toBe(40);
	});
	test("one report with two run keys for one model adds both deltas, prices the sum, and a replay adds nothing", async () => {
		const id = await seed("claude_code");
		const two = [aent("act-a", { input: 10, output: 5 }), aent("act-b", { input: 7, output: 3 })];
		await rec(id, two, add(), "claude_headless");
		const [row] = await rowsOf(id);
		expect([row?.inputTokens, row?.outputTokens]).toEqual([17, 8]);
		const single = await seed("claude_code");
		await rec(single, [aent("act-z", { input: 17, output: 8 })], add(), "claude_headless");
		expect(row?.estCostMicroUsd).toBe((await rowsOf(single))[0]?.estCostMicroUsd ?? null);
		expect((await rec(id, two, add(), "claude_headless")).status).toBe("replay");
		expect((await rowsOf(id))[0]?.inputTokens).toBe(17);
	});
	test("an additive total is capped in SQL at the counter maximum and priced as capped", async () => {
		const id = await seed("claude_code");
		const near = USAGE_COUNTER_MAX - 5;
		await rec(id, [aent("act-1", { input: near, output: 1 })], add(), "claude_headless");
		await rec(id, [aent("act-2", { input: 100, output: 1 })], add(), "claude_headless");
		const [row] = await rowsOf(id);
		expect(row?.inputTokens).toBe(USAGE_COUNTER_MAX);
		expect(row?.outputTokens).toBe(2);
		const exact = await seed("claude_code");
		await rec(
			exact,
			[aent("act-1", { input: USAGE_COUNTER_MAX, output: 2 })],
			add(),
			"claude_headless",
		);
		expect(row?.estCostMicroUsd).toBe((await rowsOf(exact))[0]?.estCostMicroUsd ?? null);
	});
	test("a failure after the receipt insert leaves no receipt, and the resend stores once", async () => {
		const id = await seed("claude_code");
		svc._setAfterReceiptHookForTest(() => {
			throw new Error("boom");
		});
		await expect(rec(id, [aent("act-x")], add(), "claude_headless")).rejects.toThrow("boom");
		expect(
			await getDb().select().from(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id)),
		).toEqual([]);
		svc._setAfterReceiptHookForTest(null);
		await rec(id, [aent("act-x")], add(), "claude_headless");
		expect((await rowsOf(id))[0]?.inputTokens).toBe(10);
	});
	test("reset clears rows and receipts, and a replay after it re-creates both together", async () => {
		const id = await seed("claude_code");
		await rec(id, [aent("act-1")], add(), "claude_headless");
		expect(await svc.resetUsage(id)).toBe(1);
		expect(await rowsOf(id)).toEqual([]);
		expect(
			await getDb().select().from(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id)),
		).toEqual([]);
		await rec(id, [aent("act-1")], add(), "claude_headless");
		expect((await rowsOf(id)).length).toBe(1);
		expect(
			(await getDb().select().from(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id)))
				.length,
		).toBe(1);
	});
});

describe("recordUsage: recheck and cascade", () => {
	test("an ingest write under the lock sees a managed row created since its pre-check", async () => {
		const id = await seed();
		svc._setBeforeUsageTransactionHookForTest(async () => {
			await getDb()
				.insert(managedSessions)
				.values({ sessionId: id, launchRequestId: "l", supervisorId: "h" });
		});
		const r = await rec(id, [ent()]);
		expect(r).toMatchObject({ status: "refused", reason: "managed" });
		expect(await rowsOf(id)).toEqual([]);
	});
	test("a changed owner or recorded key is refused as attributionChanged", async () => {
		const id = await seed();
		await getDb()
			.update(sessions)
			.set({ ownerUserId: "someone" })
			.where(eq(sessions.sessionId, id));
		expect(await rec(id, [ent()])).toMatchObject({
			status: "refused",
			reason: "attributionChanged",
		});
	});
	test("a missing session is refused, and deleting a session cascades both tables", async () => {
		expect(await rec("no-such-session", [ent()])).toMatchObject({ reason: "session_missing" });
		const id = await seed("claude_code");
		await rec(
			id,
			[ent({ runKey: "r" })],
			{ merge: "additive", agent: "claude_code", accounting: "anthropic" },
			"claude_headless",
		);
		await getDb().delete(sessions).where(eq(sessions.sessionId, id));
		expect(await rowsOf(id)).toEqual([]);
		expect(
			await getDb().select().from(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id)),
		).toEqual([]);
	});
});

describe("readers", () => {
	const solo = { mode: "solo", role: "admin", userId: null, label: "anonymous" } as Actor;
	test("unpriced tokens equal the unpriced rows' billable tokens", async () => {
		const id = await seed("claude_code");
		const a = { agent: "claude_code", accounting: "anthropic" };
		await rec(
			id,
			[
				ent({ model: "claude-sonnet-5", input: 1000, output: 0 }),
				ent({ model: "gpt-5.5", input: 900_000, output: 100_000 }),
				ent({ model: "other", input: 5, output: 5 }),
			],
			a,
			"claude_relay",
		);
		const detail = await svc.usageDetailFor(id);
		expect(detail?.summary.unpricedTokens).toBe(1_000_000 + 10);
		expect(detail?.summary.estCostUsd).toBeCloseTo(0.002, 6);
		expect(detail?.summary.costLowerBound).toBe(true);
		const brief = (await svc.usageSummariesFor(solo, [{ sessionId: id, ownerUserId: null }])).get(
			id,
		);
		expect(brief?.totalTokens).toBe(1_001_010);
	});
});
