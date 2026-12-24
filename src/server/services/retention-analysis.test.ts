/** Retention of analysis runs (AGEN-165, D7, D12): purge, prune and the quota sweep, with event retention on and off. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { cleanupFixture, newRun, quotaUsed, runRow } from "../test-utils/analysis-runs-fixture.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { aiAnalysisQuota, aiAnalysisRuns, sessions, settings } = await import(
	"../db/schema/index.js"
);
const store = await import("./ai/analysis/runs-store.js");
const { runRetentionPass } = await import("./retention-service.js");

beforeAll(() => initializeDatabase());

async function setEventDays(days: number | null) {
	await getDb().delete(settings).where(eq(settings.key, "eventsRetentionDays"));
	if (days !== null) {
		await getDb().insert(settings).values({
			key: "eventsRetentionDays",
			value: days,
			updatedAt: new Date().toISOString(),
		});
	}
}
beforeEach(async () => {
	await cleanupFixture();
	await setEventDays(null);
});
afterEach(async () => {
	await cleanupFixture();
	await setEventDays(null);
});
afterAll(async () => {
	await cleanupFixture();
});

const DAY = 86_400_000;
async function finished(createdAt: Date) {
	const made = await newRun({ now: createdAt });
	if (!made.result.ok) throw new Error("fixture run refused");
	const id = made.result.id;
	await store.endRunAlone(id, {
		status: "succeeded",
		guard: { from: "queued" },
		patch: { report: { overview: "x" } as never },
	});
	await getDb()
		.update(aiAnalysisRuns)
		.set({ createdAt: createdAt.toISOString() })
		.where(eq(aiAnalysisRuns.id, id));
	return { id, ids: made.ids };
}

describe("analysis retention", () => {
	test("session delete purges on the next pass", async () => {
		const run = await finished(new Date());
		await getDb()
			.delete(sessions)
			.where(eq(sessions.sessionId, run.ids[0] ?? ""));
		const result = await runRetentionPass();
		expect(result.analysisReportsPurged).toBe(1);
		const row = await runRow(run.id);
		expect(row?.purgedReason).toBe("consent_missing");
		expect(row?.report).toBeNull();
		expect((await runRetentionPass()).analysisReportsPurged).toBe(0);
	});

	test("run at the cutoff is kept, one ms older is deleted", async () => {
		const now = new Date();
		const edge = await finished(new Date(now.getTime() - 90 * DAY));
		const older = await finished(new Date(now.getTime() - 90 * DAY - 1));
		const result = await runRetentionPass(now);
		expect(result.analysisRunsDeleted).toBe(1);
		expect(await runRow(edge.id)).toBeDefined();
		expect(await runRow(older.id)).toBeUndefined();
	});

	test("shorter event window wins", async () => {
		await setEventDays(10);
		const now = new Date();
		const old = await finished(new Date(now.getTime() - 11 * DAY));
		const fresh = await finished(new Date(now.getTime() - 9 * DAY));
		await runRetentionPass(now);
		expect(await runRow(old.id)).toBeUndefined();
		expect(await runRow(fresh.id)).toBeDefined();
	});

	test("runs pruned with event retention off", async () => {
		await setEventDays(null);
		const now = new Date();
		const old = await finished(new Date(now.getTime() - 100 * DAY));
		const result = await runRetentionPass(now);
		expect(result.disabled).toBe(true);
		expect(result.analysisRunsDeleted).toBe(1);
		expect(await runRow(old.id)).toBeUndefined();
	});

	test("quota row two days old is deleted, one day old is kept", async () => {
		const now = new Date("2026-12-23T12:00:00.000Z");
		await getDb()
			.insert(aiAnalysisQuota)
			.values([
				{ subject: "local", capDate: "2026-12-21", used: 3 },
				{ subject: "local", capDate: "2026-12-22", used: 3 },
			]);
		const result = await runRetentionPass(now);
		expect(result.analysisQuotaRowsDeleted).toBe(1);
		expect(await quotaUsed("local", "2026-12-21")).toBeNull();
		expect(await quotaUsed("local", "2026-12-22")).toBe(3);
	});

	test("quota row tied to a queued or running run is kept", async () => {
		const now = new Date("2026-12-23T12:00:00.000Z");
		const made = await newRun({ now: new Date("2026-12-20T12:00:00.000Z") });
		if (!made.result.ok) throw new Error("fixture run refused");
		expect(await quotaUsed("local", "2026-12-20")).toBe(1);
		const result = await runRetentionPass(now);
		expect(result.analysisQuotaRowsDeleted).toBe(0);
		expect(await quotaUsed("local", "2026-12-20")).toBe(1);
	});

	test("stuck running row is ended through endRun before deletion", async () => {
		const now = new Date();
		const made = await newRun({ now: new Date(now.getTime() - 100 * DAY) });
		if (!made.result.ok) throw new Error("fixture run refused");
		const id = made.result.id;
		await store.claimNextRun(1);
		await getDb()
			.update(aiAnalysisRuns)
			.set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" })
			.where(eq(aiAnalysisRuns.id, id));
		const before = await quotaUsed("local", store.capDateOf(new Date(now.getTime() - 100 * DAY)));
		expect(before).toBe(1);
		const result = await runRetentionPass(now);
		expect(result.analysisRunsDeleted).toBe(1);
		expect(await runRow(id)).toBeUndefined();
		// The slot was released by the end, not by the delete: no row holds it any more, and the quota unit went back
		// (the quota row itself is old enough to be swept in the same pass, so either 0 or gone is correct).
		const after = await quotaUsed("local", store.capDateOf(new Date(now.getTime() - 100 * DAY)));
		expect(after === null || after === 0).toBe(true);
		const second = await newRun({ now });
		expect(second.result.ok).toBe(true);
	});
});
