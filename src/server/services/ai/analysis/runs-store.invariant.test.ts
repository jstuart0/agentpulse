/**
 * The slot and quota invariant (AGEN-165, D12): over every row, an active run holds the slot and only it does,
 * and a subject-day's `used` equals its reserved runs plus its queued and running ones. Each of the six ending
 * paths is driven, then the invariant is asserted.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { aiAnalysisQuota, aiAnalysisRuns } = await import("../../../db/schema/index.js");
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

async function assertInvariant() {
	const runs = await getDb().select().from(aiAnalysisRuns);
	for (const run of runs) {
		const active = run.status === "queued" || run.status === "running";
		expect(run.activeSubject !== null).toBe(active);
	}
	const quotas = await getDb().select().from(aiAnalysisQuota);
	for (const q of quotas) {
		const expected = runs.filter(
			(r) =>
				r.subject === q.subject &&
				r.capDate === q.capDate &&
				(r.spendReserved || r.status === "queued" || r.status === "running"),
		).length;
		expect(q.used).toBe(expected);
	}
}

async function created(subject = "user:inv") {
	const made = await fx.newRun({ subject });
	if (!made.result.ok) throw new Error("create failed");
	return { id: made.result.id, ids: made.ids };
}

describe("run slot and quota invariant", () => {
	test("invariant holds after executor terminal", async () => {
		const { id } = await created();
		const claim = await store.claimNextRun(900);
		await store.markSpendReserved(id, claim?.leaseToken ?? "");
		await store.failRun(id, claim?.leaseToken ?? "", "provider_error");
		await assertInvariant();
		const second = await created();
		const claim2 = await store.claimNextRun(900);
		await store.failRun(second.id, claim2?.leaseToken ?? "", "no_provider");
		await assertInvariant();
	});

	test("invariant holds after reclaim at the attempt cap", async () => {
		const { id } = await created();
		for (let i = 0; i < store.ANALYSIS_MAX_ATTEMPTS; i++) {
			await store.claimNextRun(1);
			await Bun.sleep(5);
			await store.reclaimExpiredRuns(new Date(Date.now() + 60_000));
			await assertInvariant();
		}
		expect((await fx.runRow(id))?.status).toBe("failed");
		expect((await fx.runRow(id))?.lastErrorCode).toBe("interrupted");
	});

	test("invariant holds after boot recovery", async () => {
		const { id } = await created();
		await store.claimNextRun(900);
		expect(await store.recoverInterruptedAnalysisRuns()).toBe(1);
		expect((await fx.runRow(id))?.status).toBe("failed");
		await assertInvariant();
	});

	test("invariant holds after withdrawal of a queued run", async () => {
		const { id, ids } = await created();
		await consent.withdrawConsent(ids[0] ?? "");
		expect((await fx.runRow(id))?.status).toBe("cancelled");
		await assertInvariant();
	});

	test("invariant holds after withdrawal of a running run", async () => {
		const { id, ids } = await created();
		const claim = await store.claimNextRun(900);
		await consent.withdrawConsent(ids[0] ?? "");
		const row = await fx.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_withdrawn");
		expect(await store.failRun(id, claim?.leaseToken ?? "", "provider_error")).toBe(false);
		await assertInvariant();
	});

	test("invariant holds after user cancel of a queued run", async () => {
		const { id } = await created();
		expect(await store.cancelQueuedRun(id)).toBe(true);
		expect(await store.cancelQueuedRun(id)).toBe(false);
		await assertInvariant();
	});

	test("invariant holds after the retention prune of a stuck row", async () => {
		const { id } = await created();
		await store.claimNextRun(1);
		await getDb()
			.update(aiAnalysisRuns)
			.set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" })
			.where(eq(aiAnalysisRuns.id, id));
		const ended = await store.endRunAlone(id, {
			status: "failed",
			code: "interrupted",
			guard: { from: "running", leaseExpiredBefore: new Date().toISOString() },
		});
		expect(ended).toBe(true);
		await assertInvariant();
	});
});
