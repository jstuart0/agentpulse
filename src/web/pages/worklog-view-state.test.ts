import { describe, expect, test } from "bun:test";
import type { WorklogDayView, WorklogSettings } from "../../shared/analysis-worklog.js";
import {
	coverageNote,
	dateIn,
	generateState,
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
