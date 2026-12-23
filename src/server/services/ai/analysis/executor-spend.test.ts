import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import { eq } from "drizzle-orm";
import "../__test_db.js";
import { getDb, initializeDatabase } from "../../../db/client.js";
import { aiAnalysisRuns } from "../../../db/schema/index.js";

const A = await import("../../../test-utils/analysis-harness.js");
const { H } = A;
const { stopAnalysisWorker, _setAnalysisWorkerHooksForTest } = await import("./worker.js");
const store = await import("./runs-store.js");
const spend = await import("../spend-service.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");

let stub: ReturnType<typeof H.startStub>;
let restoreAuth = () => {};
beforeAll(async () => {
	await initializeDatabase();
	stub = H.startStub();
});
afterAll(async () => {
	await stub.stop();
});
beforeEach(async () => {
	await resetIdentityState();
	await A.resetAnalysisWorld(stub);
	await A.enableAnalysis();
	await H.seedProvider(stub);
	spend.resetUnknownOutcome();
	restoreAuth = A.withAuthOff();
});
afterEach(async () => {
	restoreAuth();
	setSystemTime();
	await stopAnalysisWorker(50);
	stub.releaseGates();
	await A.resetAnalysisWorld(stub);
	spend.resetUnknownOutcome();
});

const script = (...a: Parameters<typeof stub.script>[1][]) => stub.script("openai", ...a);
const calls = () => stub.requests("openai").length;
const bad = { text: "no json", usage: H.STUB_USAGE };

async function queued() {
	const s = await A.seedConsented();
	return { s, id: await A.queueRun([s.sessionId]) };
}

describe("analysis spend", () => {
	test("no outstanding reservation after any terminal path", async () => {
		// success
		const one = await queued();
		script({ text: A.analysisAnswer([`S1E${one.s.editId}`]), usage: H.STUB_USAGE });
		await A.drain();
		const first = await A.runRow(one.id);
		expect(await H.daySpend()).toBe(first?.costCents ?? -1);
		// parse failure after the repair
		const two = await queued();
		script(bad, bad);
		await A.drain();
		const second = await A.runRow(two.id);
		expect(second?.lastErrorCode).toBe("parse_failed");
		expect(await H.daySpend()).toBe((first?.costCents ?? 0) + (second?.costCents ?? 0));
		// provider error
		const three = await queued();
		script({ text: "", status: 500, errorBody: "boom" });
		await A.drain();
		const third = await A.runRow(three.id);
		expect(await H.daySpend()).toBe(
			(first?.costCents ?? 0) + (second?.costCents ?? 0) + (third?.costCents ?? 0),
		);
	});

	test("refused reservation makes no call", async () => {
		const { id } = await queued();
		await H.setDaySpend(spend.DEFAULT_DAILY_CAP_CENTS);
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(id))?.lastErrorCode).toBe("spend_cap_reached");
	});

	test("refused top-up makes no repair", async () => {
		const { id } = await queued();
		// A first answer that reports far more input than the reservation held: the repair's top-up must be refused.
		script({ text: "no json", usage: { input: 50_000_000, output: 1_000 } });
		await A.drain();
		expect(calls()).toBe(1);
		expect((await A.runRow(id))?.lastErrorCode).toBe("spend_cap_reached");
	});

	test("null session credits no session", async () => {
		const { s, id } = await queued();
		script({ text: A.analysisAnswer([`S1E${s.editId}`]), usage: H.STUB_USAGE });
		await A.drain();
		expect((await A.runRow(id))?.status).toBe("succeeded");
		expect(await H.sessionSpend(s.sessionId)).toBe(0);
	});

	test("reservation crossing midnight settles on its own day", async () => {
		const { s } = await queued();
		const start = new Date();
		start.setHours(23, 59, 0, 0);
		setSystemTime(start);
		const startDay = H.localDate(start);
		const gate = stub.createGate();
		script({ text: A.analysisAnswer([`S1E${s.editId}`]), usage: H.STUB_USAGE, gate });
		const done = A.drain();
		await gate.arrived;
		const after = new Date(start.getTime() + 5 * 60_000);
		setSystemTime(after);
		gate.release();
		await done;
		expect(await H.daySpend()).toBe(0);
		const rows = await getDb()
			.select()
			.from((await import("../../../db/schema/index.js")).aiDailySpend);
		expect(rows.find((r) => r.date === startDay)?.spendCents ?? 0).toBeGreaterThan(0);
	});

	test("reclaim does not charge twice", async () => {
		const { s, id } = await queued();
		const claim = await store.claimNextRun(900);
		await store.markSpendReserved(id, claim?.leaseToken ?? "");
		await getDb()
			.update(aiAnalysisRuns)
			.set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" })
			.where(eq(aiAnalysisRuns.id, id));
		expect(await store.reclaimExpiredRuns()).toBe(1);
		script({ text: A.analysisAnswer([`S1E${s.editId}`]), usage: H.STUB_USAGE });
		await A.drain();
		const row = await A.runRow(id);
		expect(row?.status).toBe("succeeded");
		expect(await H.daySpend()).toBe(row?.costCents ?? -1);
		expect(calls()).toBe(1);
	});

	test("analysis share refuses past half the cap", async () => {
		const first = await queued();
		await getDb()
			.update(aiAnalysisRuns)
			.set({ status: "succeeded", activeSubject: null, spendReserved: true, costCents: 249 })
			.where(eq(aiAnalysisRuns.id, first.id));
		const second = await queued();
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(second.id))?.lastErrorCode).toBe("analysis_spend_share_reached");
	});

	test("summary unknown-outcome charges count against analysis and back", async () => {
		// Into analysis: a ceiling already reached by summary charges refuses the run before any call.
		const { id } = await queued();
		spend.recordUnknownOutcomeCharge(spend.unknownOutcomeCeilingCents(), spend.today());
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(id))?.lastErrorCode).toBe("spend_cap_reached");
		spend.resetUnknownOutcome();
		// Back to the shared pot: an analysis call that times out is an unknown outcome and is counted.
		await queued();
		script({ ...bad, gate: stub.createGate() });
		_setAnalysisWorkerHooksForTest({ callTimeoutMs: 100 });
		await A.drain();
		expect(spend.unknownOutcomeCents()).toBeGreaterThan(0);
	});
});
