/** The atomic manual quota and the shared slot (AGEN-166, W6, W7): real transactions on whichever backend is under test. */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../../../db/__test_db.js";

const { initializeDatabase } = await import("../../../db/client.js");
const fx = await import("../../../test-utils/worklog-fixture.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");
const wl = await import("./worklog.js");
const store = await import("./runs-store.js");

const D = "2033-03-09";
const NOW = new Date("2033-03-10T12:00:00Z");
const SUBJECT = "local";

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanWorklogFixture();
	await resetIdentityState();
});
afterEach(async () => {
	await fx.cleanWorklogFixture();
});

async function ready(manualFailures: number) {
	const subject = await fx.enableLog();
	await fx.seedLogSession({ at: `${D} 10:00:00` });
	for (let n = 1; n <= manualFailures; n++) {
		await fx.insertRun({
			subject,
			date: D,
			status: "failed",
			errorCode: "provider_error",
			scheduleKey: `worklog:${subject}:${D}:manual:${n}`,
		});
	}
	return subject;
}

const manual = (subject: string) =>
	wl.enqueueWorklogRun({ subject, userId: null, date: D, trigger: "manual", now: NOW });

describe("manual generation", () => {
	test("two concurrent manual generations at count 4 make one run", async () => {
		const subject = await ready(4);
		const results = await Promise.allSettled([manual(subject), manual(subject)]);
		const won = results.filter((r) => r.status === "fulfilled");
		const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
		expect(won).toHaveLength(1);
		expect(lost).toHaveLength(1);
		expect((lost[0]?.reason as { code?: string }).code).toBe("worklog_manual_limit");
		const rows = await fx.runsOf(subject);
		expect(rows.filter((r) => r.scheduleKey?.includes(":manual:5"))).toHaveLength(1);
		expect(rows).toHaveLength(5);
	});

	test("a second manual conflict below 5 answers busy", async () => {
		const subject = await ready(2);
		const results = await Promise.allSettled([manual(subject), manual(subject)]);
		const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(lost).toHaveLength(1);
		// Either the attempt number or the slot was taken: below the limit the caller is told to try again.
		expect(["busy", "run_in_progress"]).toContain(
			(lost[0]?.reason as { code?: string }).code ?? "",
		);
		expect((await fx.runsOf(subject)).filter((r) => r.status === "queued")).toHaveLength(1);
	});

	test("manual generation while a report runs is run_in_progress", async () => {
		const subject = await ready(0);
		const report = await store.createRun({
			subject,
			requestedByUserId: null,
			requestedByKeyId: null,
			timeFrom: "2033-03-01T00:00:00.000Z",
			timeTo: "2033-03-02T00:00:00.000Z",
			scope: [],
		});
		expect(report.ok).toBe(true);
		await expect(manual(subject)).rejects.toMatchObject({ code: "run_in_progress" });
	});
});

describe("the slot", () => {
	test("report and work-log runs keep the slot invariant", async () => {
		const subject = await ready(0);
		const log = await manual(subject);
		expect(log.ok && "id" in log).toBe(true);
		const report = await store.createRun({
			subject,
			requestedByUserId: null,
			requestedByKeyId: null,
			timeFrom: "2033-03-01T00:00:00.000Z",
			timeTo: "2033-03-02T00:00:00.000Z",
			scope: [],
		});
		expect(report).toEqual({ ok: false, code: "run_in_progress" });
		const active = (await fx.runsOf(subject)).filter((r) => r.activeSubject !== null);
		expect(active).toHaveLength(1);
		expect(active[0]?.kind).toBe("worklog");
		expect(SUBJECT).toBe(subject);
	});
});
