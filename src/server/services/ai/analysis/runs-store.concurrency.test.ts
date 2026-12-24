/** Races over the run store (AGEN-165, D4, D12): each asserts the invariant, not an order. */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { aiAnalysisRuns, aiAnalysisQuota } = await import("../../../db/schema/index.js");
const store = await import("./runs-store.js");
const consent = await import("./consent.js");
const fx = await import("../../../test-utils/analysis-runs-fixture.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanupFixture();
	await resetIdentityState();
});
afterEach(() => fx.cleanupFixture());

const scopeOf = (sessionId: string) => [
	{ sessionId, ordinal: 1, label: "S", agentType: "claude_code", machine: null, projectId: null },
];
const input = (subject: string, sessionId: string) => ({
	subject,
	requestedByUserId: null,
	requestedByKeyId: null,
	timeFrom: "2026-12-01T00:00:00.000Z",
	timeTo: "2026-12-02T00:00:00.000Z",
	scope: scopeOf(sessionId),
});

describe("run store races", () => {
	test("cancel versus claim: exactly one wins", async () => {
		const made = await fx.newRun();
		if (!made.result.ok) throw new Error("create failed");
		const [cancelled, claimed] = await Promise.all([
			store.cancelQueuedRun(made.result.id),
			store.claimNextRun(900),
		]);
		expect(Number(cancelled) + Number(claimed !== null)).toBe(1);
		const row = await fx.runRow(made.result.id);
		expect(row?.status).toBe(cancelled ? "cancelled" : "running");
	});

	test("two claimers take one run", async () => {
		await fx.newRun();
		const results = await Promise.all([store.claimNextRun(900), store.claimNextRun(900)]);
		expect(results.filter((r) => r !== null)).toHaveLength(1);
	});

	test("withdrawal racing a success write leaves the run purged", async () => {
		const made = await fx.newRun();
		if (!made.result.ok) throw new Error("create failed");
		const claim = await store.claimNextRun(900);
		const data = {
			report: {
				overview: "x",
				accomplishments: [],
				validations: [],
				unfinished: [],
				decisions: [],
			},
			coverage: { status: "full", sessions: [] },
			provenance: {
				providerKind: "stub",
				model: "m",
				promptVersion: "v",
				generatedAt: "2026-12-01T00:00:00.000Z",
			},
			excludedSessionIds: [],
			scope: scopeOf(made.ids[0] ?? ""),
			promptVersion: "v",
			providerKind: "stub",
			providerModel: "m",
			inputTokens: 1,
			outputTokens: 1,
			costCents: 0,
		} as unknown as Parameters<typeof store.completeRun>[2];
		await Promise.all([
			store.completeRun(made.result.id, claim?.leaseToken ?? "", data, []),
			consent.withdrawConsent(made.ids[0] ?? ""),
		]);
		const row = await fx.runRow(made.result.id);
		expect(row?.report).toBeNull();
		expect(row?.purgedAt === null && row?.status === "succeeded").toBe(false);
		expect(row?.activeSubject).toBeNull();
	});

	test("two concurrent creates for one subject: one run, one run_in_progress", async () => {
		const a = await fx.seedConsentedSession();
		const b = await fx.seedConsentedSession();
		const results = await Promise.all([
			store.createRun(input("user:race", a)),
			store.createRun(input("user:race", b)),
		]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.find((r) => !r.ok)).toEqual({ ok: false, code: "run_in_progress" });
		const runs = await getDb()
			.select()
			.from(aiAnalysisRuns)
			.where(eq(aiAnalysisRuns.subject, "user:race"));
		expect(runs).toHaveLength(1);
	});

	test("report and work-log run for one subject: one active", async () => {
		const a = await fx.seedConsentedSession();
		const b = await fx.seedConsentedSession();
		const results = await Promise.all([
			store.createRun(input("user:shared", a)),
			store.createRun(input("user:shared", b)),
		]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
	});

	test("concurrent creates at quota 19: one run, one daily_run_limit", async () => {
		const capDate = store.capDateOf(new Date());
		await getDb()
			.insert(aiAnalysisQuota)
			.values({ subject: "user:q19", capDate, used: store.ANALYSIS_DAILY_RUN_LIMIT - 1 });
		const a = await fx.seedConsentedSession();
		const b = await fx.seedConsentedSession();
		const results = await Promise.all([
			store.createRun(input("user:q19", a)),
			store.createRun(input("user:q19", b)),
		]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		const refused = results.find((r) => !r.ok);
		expect(
			refused && !refused.ok && ["daily_run_limit", "run_in_progress"].includes(refused.code),
		).toBe(true);
		expect(await fx.quotaUsed("user:q19", capDate)).toBe(store.ANALYSIS_DAILY_RUN_LIMIT);
	});
});
