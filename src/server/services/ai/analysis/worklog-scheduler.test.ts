import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { aiAnalysisQuota } = await import("../../../db/schema/index.js");
const { countDbCalls } = await import("../../../test-utils/db-call-counter.js");
const fx = await import("../../../test-utils/worklog-fixture.js");
const harness = await import("../../../test-utils/analysis-harness.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");
const sched = await import("./worklog-scheduler.js");
const store = await import("./runs-store.js");
const { subjectOffsetMinutes } = await import("./day-window.js");

const D = "2033-03-09";
const NOW = new Date("2033-03-10T12:00:00Z");
const MIN = 60_000;

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanWorklogFixture();
	await resetIdentityState();
	sched._resetWorklogSchedulerForTest();
});
afterEach(async () => {
	await fx.cleanWorklogFixture();
	await harness.H.resetWorld(null);
});

const SUBJECT = "local";
const startOf = (date: string) =>
	Date.parse(`${date}T00:00:00Z`) + 86_400_000 + (30 + subjectOffsetMinutes(SUBJECT)) * MIN;

function state(runs: import("./worklog-scheduler.js").RunBrief[] = []) {
	return {
		subject: SUBJECT,
		userId: null,
		enabledOn: "2033-03-01",
		zones: [{ effectiveFrom: "2033-03-01", timezone: "UTC" }],
		runs,
	};
}

let seq = 0;
function failed(
	code: string | null,
	completedMs: number,
	over: Partial<import("./worklog-scheduler.js").RunBrief> = {},
) {
	seq++;
	return {
		id: `r${seq}`,
		date: D,
		status: "failed",
		errorCode: code,
		scheduleKey: `worklog:${SUBJECT}:${D}:auto:${seq}`,
		completedAt: new Date(completedMs).toISOString(),
		...over,
	};
}
const dueOn = (runs: import("./worklog-scheduler.js").RunBrief[], nowMs: number) =>
	sched.dueDates(state(runs), nowMs).includes(D);

describe("when a date is due", () => {
	test("first attempt waits for the subject offset", () => {
		const start = startOf(D);
		expect(dueOn([], start - 1)).toBe(false);
		expect(dueOn([], start)).toBe(true);
		expect(subjectOffsetMinutes(SUBJECT)).toBeLessThan(60);
	});

	test("retry not at 59 minutes", () => {
		const t = startOf(D) + 5 * MIN;
		expect(dueOn([failed("provider_error", t)], t + 59 * MIN)).toBe(false);
	});

	test("retry at 60 minutes", () => {
		const t = startOf(D) + 5 * MIN;
		expect(dueOn([failed("provider_error", t)], t + 60 * MIN)).toBe(true);
	});

	test("last attempt six hours after the second", () => {
		const t1 = startOf(D) + 5 * MIN;
		const t2 = t1 + 61 * MIN;
		const runs = [failed("provider_timeout", t1), failed("interrupted", t2)];
		expect(dueOn(runs, t2 + 6 * 60 * MIN - 1)).toBe(false);
		expect(dueOn(runs, t2 + 6 * 60 * MIN)).toBe(true);
		// Three counted attempts end the date.
		const third = [...runs, failed("provider_error", t2 + 6 * 60 * MIN)];
		expect(dueOn(third, t2 + 30 * 60 * MIN)).toBe(false);
	});

	test("terminal code ends the date", () => {
		const t = startOf(D) + 5 * MIN;
		for (const code of [
			"no_provider",
			"provider_auth",
			"provider_refused",
			"parse_failed",
			"output_truncated",
			"not_authorized",
		]) {
			expect(dueOn([failed(code, t)], t + 24 * 60 * MIN)).toBe(false);
		}
	});

	test("uncounted code waits an hour and does not count", () => {
		const t = startOf(D) + 5 * MIN;
		const runs = [
			failed("spend_cap_reached", t),
			failed("analysis_spend_share_reached", t + 61 * MIN),
			failed("consent_missing", t + 122 * MIN),
		];
		expect(dueOn(runs, t + 122 * MIN + 59 * MIN)).toBe(false);
		// Three of them are still not three attempts.
		expect(dueOn(runs, t + 122 * MIN + 60 * MIN)).toBe(true);
	});

	test("a date with a succeeded or running run is never due", () => {
		const start = startOf(D);
		const base = { id: "x", date: D, errorCode: null, scheduleKey: null, completedAt: null };
		for (const status of ["succeeded", "queued", "running"]) {
			expect(dueOn([{ ...base, status }], start + 1000 * MIN)).toBe(false);
		}
	});

	test("only one missed date is caught up", () => {
		expect(sched.dueDates(state(), NOW.getTime())).toEqual(["2033-03-09", "2033-03-08"]);
	});
});

describe("a tick", () => {
	async function ready(opts: { auth?: "off" | "on" } = {}) {
		await harness.enableAnalysis();
		const restore = opts.auth === "on" ? () => {} : harness.withAuthOff();
		return restore;
	}

	test("quiet tick is one statement", async () => {
		const restore = await ready();
		try {
			const subject = await fx.enableLog();
			await fx.insertRun({ subject, date: "2033-03-09", noSessions: true });
			await fx.insertRun({ subject, date: "2033-03-08", noSessions: true });
			await sched.runWorklogTick({ now: NOW }); // warms the flag caches
			let result = { due: -1, enqueued: -1 } as Awaited<ReturnType<typeof sched.runWorklogTick>>;
			const calls = await countDbCalls(async () => {
				result = await sched.runWorklogTick({ now: NOW });
			});
			expect(result).toEqual({ due: 0, enqueued: 0 });
			expect(calls).toBe(1);
		} finally {
			restore();
		}
	});

	test("daily cap leaves no row and the date is caught up tomorrow", async () => {
		const restore = await ready();
		try {
			const subject = await fx.enableLog();
			await fx.seedLogSession({ at: `${D} 10:00:00` });
			await getDb()
				.insert(aiAnalysisQuota)
				.values({ subject, capDate: "2033-03-10", used: store.ANALYSIS_DAILY_RUN_LIMIT });
			const first = await sched.runWorklogTick({ now: NOW });
			expect(first.enqueued).toBe(0);
			expect(await fx.runsOf(subject)).toHaveLength(0);
			// Tomorrow: the cap-day has rolled over and D is now the catch-up date.
			const tomorrow = new Date("2033-03-11T12:00:00Z");
			const second = await sched.runWorklogTick({ now: tomorrow });
			expect(second.enqueued).toBeGreaterThanOrEqual(1);
			const rows = await fx.runsOf(subject);
			const caught = rows.find((r) => r.worklogDate === D);
			expect(caught?.status).toBe("queued");
			expect(caught?.kind).toBe("worklog");
		} finally {
			restore();
		}
	});

	test("local subject skipped while auth is on", async () => {
		const restore = await ready({ auth: "on" });
		try {
			const subject = await fx.enableLog();
			const result = await sched.runWorklogTick({ now: NOW });
			expect(result.due).toBeGreaterThan(0);
			expect(result.enqueued).toBe(0);
			expect(await fx.runsOf(subject)).toHaveLength(0);
		} finally {
			restore();
		}
		const off = harness.withAuthOff();
		try {
			const subject = await fx.enableLog();
			await sched.runWorklogTick({ now: NOW });
			expect((await fx.runsOf(subject)).length).toBeGreaterThan(0);
		} finally {
			off();
		}
	});

	test("kill switch stops the tick", async () => {
		const restore = await ready();
		try {
			const subject = await fx.enableLog();
			await harness.H.setAiSetting("ai.killSwitch", true);
			const result = await sched.runWorklogTick({ now: NOW });
			expect(result).toEqual({ skipped: "ai_inactive", due: 0, enqueued: 0 });
			expect(await fx.runsOf(subject)).toHaveLength(0);
		} finally {
			restore();
		}
	});
});

describe("claiming and keys", () => {
	test("schedule_key conflict loser does nothing", async () => {
		const subject = await fx.enableLog();
		const key = `worklog:${subject}:${D}:auto:1`;
		await fx.insertRun({
			subject,
			date: D,
			status: "failed",
			errorCode: "provider_error",
			scheduleKey: key,
		});
		const result = await store.createRun({
			subject,
			requestedByUserId: null,
			requestedByKeyId: null,
			timeFrom: `${D}T00:00:00.000Z`,
			timeTo: "2033-03-10T00:00:00.000Z",
			scope: [],
			worklog: { date: D, timezone: "UTC", scheduleKey: key, priority: 1 },
		});
		expect(result).toEqual({ ok: false, code: "schedule_conflict" });
		expect(await fx.runsOf(subject)).toHaveLength(1);
		const quota = await getDb()
			.select()
			.from(aiAnalysisQuota)
			.where(eq(aiAnalysisQuota.subject, subject));
		expect(quota.every((q) => q.used === 0)).toBe(true);
	});

	test("manual runs are claimed first", async () => {
		await fx.insertRun({
			subject: "user:a",
			date: D,
			status: "queued",
			createdAt: "2033-03-10T01:00:00.000Z",
			priority: 1,
			report: null,
			activeSubject: true,
		});
		const manual = await fx.insertRun({
			subject: "user:b",
			date: D,
			status: "queued",
			createdAt: "2033-03-10T02:00:00.000Z",
			priority: 0,
			report: null,
			activeSubject: true,
		});
		const claimed = await store.claimNextRun(60, new Date("2033-03-10T03:00:00Z"));
		expect(claimed?.row.id).toBe(manual);
	});
});
