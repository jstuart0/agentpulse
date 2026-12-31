import { describe, expect, test } from "bun:test";
import type { WorklogDayView, WorklogSettings } from "../../shared/analysis-worklog.js";
import {
	coverageNote,
	dateIn,
	daysWithYesterday,
	generateState,
	isKnownZone,
	lastAttemptNote,
	shouldPollWorklog,
	worklogFileName,
	yesterdayFor,
	zoneDraft,
	zoneWillChange,
} from "./worklog-view-state.js";

const settings = (over: Partial<WorklogSettings> = {}): WorklogSettings => ({
	enabled: true,
	enabledOn: "2033-03-01",
	timezone: "UTC",
	pending: null,
	serverTimezone: "Europe/Berlin",
	...over,
});
const view = (over: Partial<WorklogDayView> = {}): WorklogDayView => ({
	date: "2033-03-09",
	timezone: "UTC",
	state: "log",
	run: null,
	markdown: "# x",
	overCap: [],
	mayHaveMore: false,
	latest: { status: "succeeded", errorCode: null },
	manualUsed: 0,
	manualLimit: 5,
	...over,
});
const NOW = new Date("2033-03-10T12:00:00Z");

describe("dates", () => {
	test("a date is read in the person's zone", () => {
		expect(dateIn("UTC", new Date("2033-03-10T23:30:00Z"))).toBe("2033-03-10");
		expect(dateIn("Asia/Tokyo", new Date("2033-03-10T23:30:00Z"))).toBe("2033-03-11");
		expect(dateIn("Mars/Base", NOW)).toBeNull();
	});

	test("yesterday follows the zone in force, and is null before a zone is saved", () => {
		expect(yesterdayFor(settings(), NOW)).toBe("2033-03-09");
		expect(yesterdayFor(settings({ timezone: null }), NOW)).toBeNull();
		expect(yesterdayFor(null, NOW)).toBeNull();
	});
});

describe("generate offer", () => {
	test("while AI is paused or off Generate is not offered, and says why; a running generation still reads as generating", () => {
		const off = generateState("2033-03-09", settings(), view(), NOW, false, false);
		expect(off.ok).toBe(false);
		expect(off.reason).toContain("AI is paused or turned off");
		expect(generateState("2033-03-09", settings(), view(), NOW, false, true).ok).toBe(true);
		expect(generateState("2033-03-09", settings(), view(), NOW, true, false).generating).toBe(true);
	});

	test("only yesterday, only while on, only with attempts left", () => {
		expect(generateState("2033-03-09", settings(), view(), NOW, false).ok).toBe(true);
		expect(generateState("2033-03-08", settings(), view(), NOW, false).ok).toBe(false);
		expect(generateState("2033-03-09", settings({ enabled: false }), view(), NOW, false).ok).toBe(
			false,
		);
		expect(generateState("2033-03-09", settings(), view({ manualUsed: 5 }), NOW, false).ok).toBe(
			false,
		);
		expect(generateState("2033-03-09", settings(), view(), NOW, true).ok).toBe(false);
		const running = view({ latest: { status: "running", errorCode: null } });
		expect(generateState("2033-03-09", settings(), running, NOW, false).ok).toBe(false);
	});
});

describe("polling and coverage", () => {
	test("polls while a day is being written", () => {
		expect(shouldPollWorklog([], view({ state: "pending" }))).toBe(true);
		expect(
			shouldPollWorklog(
				[{ date: "d", state: "pending", runId: null, status: null, errorCode: null }],
				null,
			),
		).toBe(true);
		expect(shouldPollWorklog([], view())).toBe(false);
	});

	test("coverage shows only when something was left out", () => {
		expect(coverageNote(view())).toBeNull();
		const note = coverageNote(view({ overCap: [{ sessionId: "s", label: "L" }] }));
		expect(note?.sessions).toHaveLength(1);
		expect(coverageNote(view({ mayHaveMore: true }))?.mayHaveMore).toBe(true);
	});
});

describe("settings form", () => {
	test("the zone pre-fills from the saved zone, else the server's", () => {
		expect(zoneDraft(settings())).toBe("UTC");
		expect(zoneDraft(settings({ timezone: null }))).toBe("Europe/Berlin");
		expect(zoneDraft(null)).toBe("UTC");
	});

	test("the warning shows only for a change of a saved zone", () => {
		expect(zoneWillChange(settings(), "Asia/Tokyo")).toBe(true);
		expect(zoneWillChange(settings(), "UTC")).toBe(false);
		expect(zoneWillChange(settings({ timezone: null }), "Asia/Tokyo")).toBe(false);
	});

	test("the download is named for the date", () => {
		expect(worklogFileName("2033-03-09")).toBe("work-log-2033-03-09.md");
	});
});

describe("review fixes", () => {
	test("yesterday is listed as none when the server has no entry, so Generate is reachable", () => {
		const listed = daysWithYesterday([], settings(), NOW);
		expect(listed).toEqual([
			{ date: "2033-03-09", state: "none", runId: null, status: null, errorCode: null },
		]);
		const entry = {
			date: "2033-03-09",
			state: "log",
			runId: "r",
			status: "succeeded",
			errorCode: null,
		} as const;
		expect(daysWithYesterday([entry], settings(), NOW)).toEqual([entry]);
		// Before the log was turned on, or while it is off, nothing is invented.
		expect(daysWithYesterday([], settings({ enabledOn: "2033-03-10" }), NOW)).toEqual([]);
		expect(daysWithYesterday([], settings({ enabled: false }), NOW)).toEqual([]);
	});

	test("a day that was never generated offers the first Generate", () => {
		const none = view({ state: "none", latest: null, markdown: null });
		expect(generateState("2033-03-09", settings(), none, NOW, false)).toEqual({
			ok: true,
			reason: null,
		});
	});

	test("a disabled log and a day before the start say why", () => {
		expect(
			generateState("2033-03-09", settings({ enabled: false }), view(), NOW, false).reason,
		).toMatch(/Turn on the daily work log/);
		expect(
			generateState("2033-03-09", settings({ enabledOn: "2033-03-10" }), view(), NOW, false).reason,
		).toMatch(/before the log was turned on/);
	});

	test("the zone field and the change warning follow a pending zone", () => {
		const pending = settings({ pending: { effectiveFrom: "2033-03-12", timezone: "Asia/Tokyo" } });
		expect(zoneDraft(pending)).toBe("Asia/Tokyo");
		expect(zoneWillChange(pending, "Asia/Tokyo")).toBe(false);
		expect(zoneWillChange(pending, "UTC")).toBe(true);
		// Nothing saved yet: this browser's zone, then the server's.
		expect(zoneDraft(settings({ timezone: null }), "America/Denver")).toBe("America/Denver");
		expect(zoneDraft(settings({ timezone: null }))).toBe("Europe/Berlin");
	});

	test("a queued or running newest attempt keeps polling, even over an existing log", () => {
		expect(shouldPollWorklog([], view({ latest: { status: "queued", errorCode: null } }))).toBe(
			true,
		);
		expect(shouldPollWorklog([], view({ latest: { status: "running", errorCode: null } }))).toBe(
			true,
		);
		expect(shouldPollWorklog([], view())).toBe(false);
	});

	test("a failed newest attempt gives its reason, above an existing log too", () => {
		const failed = view({ latest: { status: "failed", errorCode: "provider_timeout" } });
		expect(lastAttemptNote(failed)).toBe(
			"The last attempt didn't finish: The model provider didn't answer in time. Try again.",
		);
		expect(lastAttemptNote(view({ latest: { status: "failed", errorCode: "mystery" } }))).toBe(
			"The last attempt didn't finish.",
		);
		expect(lastAttemptNote(view())).toBeNull();
	});

	test("a zone this browser doesn't know is refused before saving", () => {
		expect(isKnownZone("Europe/Berlin")).toBe(true);
		expect(isKnownZone("Mars/Base")).toBe(false);
		expect(isKnownZone("  ")).toBe(false);
	});
});

describe("generate button while busy", () => {
	test("stays offered, reading Generating, while a request or the newest run is going", () => {
		const busy = generateState("2033-03-09", settings(), view(), NOW, true);
		expect(busy).toEqual({ ok: false, reason: null, generating: true });
		const running = generateState(
			"2033-03-09",
			settings(),
			view({ latest: { status: "running", errorCode: null } }),
			NOW,
			false,
		);
		expect(running).toEqual({ ok: false, reason: null, generating: true });
		expect(generateState("2033-03-09", settings(), view(), NOW, false).generating).toBeUndefined();
	});
});
