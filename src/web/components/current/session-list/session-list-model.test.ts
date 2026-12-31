import { describe, expect, test } from "bun:test";
import {
	ERROR_LIMIT,
	type ModelInput,
	WAITING_LIMIT,
	buildModel,
	groupOf,
	statusOf,
} from "./session-list-model.js";
import { row } from "./session-list-test-utils.js";

const base: ModelInput = {
	waiting: [],
	error: [],
	recent: [],
	current: null,
	statusFilter: null,
	statsTruncated: false,
};

const ids = (model: ReturnType<typeof buildModel>, group: string) =>
	model.groups.find((g) => g.id === group)?.rows.map((r) => r.sessionId);

describe("session list model", () => {
	test("groups: waiting and error are Needs you, working is Working, the rest is Idle and other", () => {
		const m = buildModel({
			...base,
			waiting: [row("w", "waiting")],
			error: [row("e", "error")],
			recent: [row("k", "working"), row("i", "idle"), row("c", "completed")],
		});
		expect(m.groups.map((g) => g.heading)).toEqual(["Needs you", "Working", "Idle and other"]);
		expect(ids(m, "needs")?.sort()).toEqual(["e", "w"]);
		expect(ids(m, "working")).toEqual(["k"]);
		expect(ids(m, "idle")?.sort()).toEqual(["c", "i"]);
	});

	test("a session that is both waiting and in the recent page shows once, with the waiting read's copy", () => {
		const waitingCopy = { ...row("s", "waiting"), displayName: "from the waiting read" };
		const m = buildModel({
			...base,
			waiting: [waitingCopy],
			recent: [row("s", "waiting"), row("t", "idle")],
		});
		expect(m.rowCount).toBe(2);
		expect(ids(m, "needs")).toEqual(["s"]);
		expect(m.groups[0]?.rows[0]?.displayName).toBe("from the waiting read");
	});

	test("a full waiting read says so; one row short does not", () => {
		const waiting = (n: number) => Array.from({ length: n }, (_, i) => row(`w${i}`, "waiting"));
		expect(buildModel({ ...base, waiting: waiting(WAITING_LIMIT) }).needsNotes).toEqual([
			"Showing the first 25 waiting sessions",
		]);
		expect(buildModel({ ...base, waiting: waiting(WAITING_LIMIT - 1) }).needsNotes).toEqual([]);
	});

	test("both reads full gives both lines, waiting first", () => {
		const many = (kind: "waiting" | "error", n: number) =>
			Array.from({ length: n }, (_, i) => row(`${kind}${i}`, kind));
		expect(
			buildModel({
				...base,
				waiting: many("waiting", WAITING_LIMIT),
				error: many("error", ERROR_LIMIT),
			}).needsNotes,
		).toEqual(["Showing the first 25 waiting sessions", "Showing the first 25 error sessions"]);
	});

	test("stats truncated gives the counts note, and only then", () => {
		expect(buildModel({ ...base, statsTruncated: true }).countsNote).toBe(
			"Counts may be incomplete.",
		);
		expect(buildModel(base).countsNote).toBeNull();
	});

	test("the current session is listed even when no read holds it", () => {
		const m = buildModel({ ...base, recent: [row("a")], current: row("far", "working") });
		expect(ids(m, "working")).toEqual(["far"]);
	});

	test("a status filter narrows the list but keeps the page's own session", () => {
		const m = buildModel({
			...base,
			recent: [row("w", "working"), row("i", "idle")],
			current: row("here", "idle"),
			statusFilter: "working",
		});
		expect(m.rowCount).toBe(3);
		expect(ids(m, "working")).toEqual(["w"]);
		expect(ids(m, "idle")).toEqual(["here"]);
	});

	test("rows within a group are newest activity first", () => {
		const m = buildModel({
			...base,
			recent: [
				row("old", "idle", "2026-12-30 08:00:00"),
				row("new", "idle", "2026-12-30 11:00:00"),
				row("mid", "idle", "2026-12-30 09:30:00"),
			],
		});
		expect(ids(m, "idle")).toEqual(["new", "mid", "old"]);
	});

	test("statusOf prefers the row's own state; groupOf maps every state", () => {
		expect(statusOf(row("x", "error"))).toBe("error");
		expect(groupOf("completed")).toBe("idle");
		expect(groupOf("error")).toBe("needs");
	});
});
