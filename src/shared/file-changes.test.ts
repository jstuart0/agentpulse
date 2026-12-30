import { describe, expect, test } from "bun:test";
import { EDIT_TOOLS as SUMMARY_EDIT_TOOLS } from "../server/services/ai/session-summary/limits.js";
import { EDIT_TOOLS, EDIT_TOOL_NAMES, groupByPrompt } from "./file-changes.js";

const prompt = (eventId: number) => ({ eventId });
const edit = (eventId: number, ...paths: (string | null)[]) => ({
	eventId,
	files: paths.map((path) => ({ path })),
});

describe("the edit tool list", () => {
	test("is the ledger's list, and the names add patch", () => {
		expect(SUMMARY_EDIT_TOOLS).toBe(EDIT_TOOLS);
		expect([...EDIT_TOOL_NAMES]).toEqual([...EDIT_TOOLS, "patch"]);
	});
});

describe("groupByPrompt", () => {
	test("gives each edit to the newest prompt before it, whatever order they arrive in", () => {
		const groups = groupByPrompt(
			[prompt(20), prompt(10), prompt(30)],
			[edit(25, "b"), edit(12, "a"), edit(11, "a")],
		);
		expect(groups.map((g) => [g.prompt?.eventId, g.edits.map((e) => e.eventId)])).toEqual([
			[10, [11, 12]],
			[20, [25]],
			[30, []],
		]);
	});

	test("puts edits before the first prompt in a group of their own", () => {
		const groups = groupByPrompt([prompt(10)], [edit(5, "a"), edit(11, "a")]);
		expect(groups.map((g) => [g.prompt?.eventId ?? null, g.edits.length])).toEqual([
			[null, 1],
			[10, 1],
		]);
		expect(groupByPrompt([], [edit(1, "a")])[0]?.prompt).toBeNull();
		expect(groupByPrompt([prompt(1)], [])).toHaveLength(1);
	});

	test("keeps files in first-touched order and their changes in id order", () => {
		const [group] = groupByPrompt([prompt(1)], [edit(4, "b", "a"), edit(2, "a"), edit(3, "b")]);
		expect(group?.files.map((f) => [f.path, f.changes.map((c) => c.edit.eventId)])).toEqual([
			["a", [2, 4]],
			["b", [3, 4]],
		]);
	});

	test("treats __proto__ as a path and never merges unknown paths", () => {
		const [group] = groupByPrompt(
			[prompt(1)],
			[edit(2, "__proto__", "constructor"), edit(3, "__proto__"), edit(4, null), edit(5, null)],
		);
		expect(group?.files.map((f) => [f.path, f.changes.length])).toEqual([
			["__proto__", 2],
			["constructor", 1],
			[null, 1],
			[null, 1],
		]);
	});
});
