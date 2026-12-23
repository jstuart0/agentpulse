import { describe, expect, test } from "bun:test";
import type {
	AnalysisPreview,
	AnalysisPreviewSession,
	AnalysisRunListEntry,
} from "../../shared/analysis-report.js";
import {
	MAX_PICK,
	consentControl,
	previewNotes,
	rangeFor,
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
