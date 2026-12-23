import { describe, expect, test } from "bun:test";
import type {
	AnalysisPreview,
	AnalysisPreviewSession,
	AnalysisRunListEntry,
} from "../../shared/analysis-report.js";
import {
	MAX_PICK,
	consentAction,
	consentControl,
	consentOffer,
	entryStatusText,
	entryTitle,
	limitMinutes,
	previewNotes,
	progressLines,
	rangeFor,
	reportHeading,
	shouldPoll,
	startState,
	togglePick,
} from "./analysis-view-state.js";

const row = (over: Partial<AnalysisPreviewSession> = {}): AnalysisPreviewSession => ({
	sessionId: "a",
	label: "A",
	agentType: "claude_code",
	machine: null,
	consented: true,
	eventsInRange: 5,
	eventsInRangeCapped: false,
	windowBeyondScan: false,
	firstEventAt: null,
	lastEventAt: null,
	...over,
});
const preview = (sessions: AnalysisPreviewSession[], range = rangeFor("24h", new Date(0))) =>
	({
		...range,
		sessions,
		reads: { keyEventsPerSession: 1, actionsPerSession: 1, scanEvents: 1 },
	}) as AnalysisPreview;

describe("picker", () => {
	test("a ninth session is refused and the list is unchanged", () => {
		let ids: string[] = [];
		for (let i = 0; i < MAX_PICK; i++) ids = togglePick(ids, `s${i}`).ids;
		const ninth = togglePick(ids, "s9");
		expect(ninth.refused).toBe(true);
		expect(ninth.ids).toEqual(ids);
		expect(togglePick(ids, "s0").ids).toHaveLength(MAX_PICK - 1);
	});
});

describe("preview and start", () => {
	test("notes say what a reader needs, with the beyond-scan sentence", () => {
		expect(previewNotes(row())).toEqual([]);
		const notes = previewNotes(row({ consented: false, eventsInRange: 0, windowBeyondScan: true }));
		expect(notes).toHaveLength(3);
	});

	test("start needs the same sessions and range as the last preview, all consented", () => {
		const range = rangeFor("24h", new Date(0));
		const p = preview([row()], range);
		expect(startState(["a"], range, p, false).ok).toBe(true);
		expect(startState(["a", "b"], range, p, false).ok).toBe(false);
		expect(startState(["a"], rangeFor("7d", new Date(0)), p, false).ok).toBe(false);
		expect(startState(["a"], range, preview([row({ consented: false })], range), false).ok).toBe(
			false,
		);
		expect(startState(["a"], range, null, false).reason).toContain("Preview");
		expect(startState(["a"], range, p, true).ok).toBe(false);
	});
});

describe("polling", () => {
	const run = (
		over: Partial<Extract<AnalysisRunListEntry, { kind: "run" }>>,
	): AnalysisRunListEntry => ({
		kind: "run",
		id: "r",
		status: "queued",
		createdAt: "",
		completedAt: null,
		requestedByUserId: null,
		mine: true,
		timeFrom: "",
		timeTo: "",
		errorCode: null,
		sessionCount: 1,
		...over,
	});
	test("only your own waiting or running runs are polled", () => {
		expect(shouldPoll([run({})], null)).toBe(true);
		expect(shouldPoll([run({ status: "running" })], null)).toBe(true);
		expect(shouldPoll([run({ status: "succeeded" })], null)).toBe(false);
		expect(shouldPoll([run({ mine: false })], null)).toBe(false);
		expect(
			shouldPoll([], {
				kind: "tombstone",
				id: "r",
				status: "queued",
				createdAt: "",
				completedAt: null,
				mine: true,
				state: "hidden",
				purgedReason: null,
			}),
		).toBe(true);
	});
});

describe("consent control", () => {
	test("solo always toggles; team follows the server's grant and withdraw rules", () => {
		expect(consentControl(false, { ownerUserId: "x" }, { userId: "y" })).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "u", effectiveRole: "member" }),
		).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "a", effectiveRole: "admin" }),
		).toBe("withdraw_only");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "m", effectiveRole: "member" }),
		).toBe("hidden");
		expect(
			consentControl(true, { ownerUserId: null }, { userId: "a", effectiveRole: "admin" }),
		).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: null }, { userId: "m", effectiveRole: "member" }),
		).toBe("withdraw_only");
	});
});

describe("list rows and headings", () => {
	const tomb = (state: "hidden" | "purged", purgedReason: "retention" | null = null) =>
		({
			kind: "tombstone",
			id: "r",
			status: "succeeded",
			createdAt: "2033-03-09T00:00:00.000Z",
			completedAt: null,
			mine: true,
			state,
			purgedReason,
		}) as AnalysisRunListEntry;

	test("a removed report says Removed and why, never its old status", () => {
		expect(entryStatusText(tomb("purged", "retention"))).toBe("Removed: retention period passed");
		expect(entryStatusText(tomb("purged"))).toBe("Removed");
		expect(entryStatusText(tomb("hidden"))).toBe("Hidden");
		expect(entryTitle(tomb("purged"))).toBe("Removed report");
	});

	test("the report heading carries the count with its plural and both ends of the range", () => {
		expect(reportHeading(1, "2033-03-09T00:00:00.000Z", "2033-03-10T00:00:00.000Z")).toMatch(
			/^Report on 1 session, .+ to .+$/,
		);
		expect(reportHeading(3, "x", "y")).toBe("Report on 3 sessions, x to y");
	});
});

describe("consent offer with the Labs flag off", () => {
	test("an included session keeps its control so it can be removed; a new grant is gone", () => {
		expect(consentOffer(false, true, "toggle")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(false, true, "withdraw_only")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(false, false, "toggle")).toEqual({ visible: false, mayTurnOn: false });
		expect(consentOffer(true, false, "toggle")).toEqual({ visible: true, mayTurnOn: true });
		expect(consentOffer(true, false, "withdraw_only")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(true, true, "hidden")).toEqual({ visible: false, mayTurnOn: false });
	});
});

describe("withdrawing consent", () => {
	test("one press no longer withdraws a session that has reports; with none it goes straight through", () => {
		expect(consentAction(true, 3)).toBe("confirm_withdraw");
		expect(consentAction(true, 1)).toBe("confirm_withdraw");
		expect(consentAction(true, 0)).toBe("withdraw");
		expect(consentAction(false, 5)).toBe("grant");
	});
});

describe("a run that is waiting or running", () => {
	test("says when it started and when it stops by itself, from the configured limit", () => {
		const running = progressLines({
			status: "running",
			startedAt: "2033-03-09T10:00:00.000Z",
			createdAt: "2033-03-09T09:59:00.000Z",
			stopsAfterSeconds: 780,
		});
		expect(running).toHaveLength(2);
		expect(running[0]).toMatch(/^Started .+\.$/);
		expect(running[1]).toBe(
			"It stops by itself within about 13 minutes if the provider doesn't answer.",
		);
		// A different configured limit gives a different number: nothing is hard-coded.
		expect(
			progressLines({
				status: "running",
				startedAt: "x",
				createdAt: "x",
				stopsAfterSeconds: 60,
			})[1],
		).toContain("about 1 minute ");
		expect(limitMinutes(61)).toBe(2);
	});

	test("queued waits, finished says nothing, an older server omits the limit line", () => {
		expect(
			progressLines({ status: "queued", startedAt: null, createdAt: "2033-03-09T10:00:00.000Z" }),
		).toEqual(["Waiting for its turn."]);
		expect(
			progressLines({ status: "succeeded", startedAt: "x", createdAt: "x", stopsAfterSeconds: 60 }),
		).toEqual([]);
		expect(progressLines({ status: "running", startedAt: "x", createdAt: "x" })).toHaveLength(1);
	});
});
