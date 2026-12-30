import { describe, expect, test } from "bun:test";
import {
	DEFAULT_DIFF_STEPS,
	type DiffLine,
	MAX_DIFF_LINES,
	MAX_EDIT_DISTANCE,
	lineDiff,
} from "./line-diff.js";

const rebuild = (lines: DiffLine[], side: "add" | "remove") =>
	lines
		.filter((l) => l.kind === "context" || l.kind === side)
		.map((l) => l.text)
		.join("\n");

const dropFinalNewline = (s: string) => (s.endsWith("\n") ? s.slice(0, -1) : s);

function rng(seed: number): () => number {
	let state = seed;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const numbered = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe("lineDiff", () => {
	test("one changed middle line is one added and one removed", () => {
		const diff = lineDiff("a\nb\nc\nd\ne", "a\nb\nX\nd\ne");
		expect([diff.added, diff.removed, diff.exact]).toEqual([1, 1, true]);
		expect(diff.lines.map((l) => `${l.kind}:${l.text}`)).toEqual([
			"context:a",
			"context:b",
			"remove:c",
			"add:X",
			"context:d",
			"context:e",
		]);
	});

	test("a replaced block lists its removed lines before its added lines", () => {
		const diff = lineDiff("k\na\nb\nc\nz", "k\nd\ne\nf\nz");
		expect(diff.lines.map((l) => l.kind)).toEqual([
			"context",
			"remove",
			"remove",
			"remove",
			"add",
			"add",
			"add",
			"context",
		]);
	});

	test("seeded random pairs rebuild both sides", () => {
		const random = rng(183);
		const words = ["", "a", "b", "c", "  x", "__proto__"];
		const make = () => {
			const count = Math.floor(random() * 14);
			const text = Array.from(
				{ length: count },
				() => words[Math.floor(random() * words.length)],
			).join("\n");
			return random() < 0.5 ? `${text}\n` : text;
		};
		let checked = 0;
		let endingInNewline = 0;
		for (let i = 0; i < 800; i++) {
			const before = make();
			const after = make();
			const diff = lineDiff(before, after);
			expect(rebuild(diff.lines, "remove")).toBe(dropFinalNewline(before));
			expect(rebuild(diff.lines, "add")).toBe(dropFinalNewline(after));
			expect(diff.added).toBe(diff.lines.filter((l) => l.kind === "add").length);
			expect(diff.removed).toBe(diff.lines.filter((l) => l.kind === "remove").length);
			expect(diff.exact).toBe(true);
			checked++;
			if (before.endsWith("\n")) endingInNewline++;
		}
		expect(checked).toBe(800);
		expect(endingInNewline).toBeGreaterThan(100);
	});

	test("one final newline is ignored, a second one is a line", () => {
		expect(lineDiff("a", "a\n")).toEqual({
			lines: [{ kind: "context", text: "a" }],
			added: 0,
			removed: 0,
			exact: true,
		});
		const grown = lineDiff("a\n", "a\n\n");
		expect([grown.added, grown.removed]).toEqual([1, 0]);
		expect(lineDiff("", "")).toEqual({ lines: [], added: 0, removed: 0, exact: true });
		expect(lineDiff("", "x\ny\n")).toMatchObject({ added: 2, removed: 0, exact: true });
	});

	test("the line cap holds at its limit and gives up one past it", () => {
		const at = (count: number) => {
			const before = numbered("l", count);
			const after = [...before];
			after[0] = "first";
			after[count - 1] = "last";
			return lineDiff(before.join("\n"), after.join("\n"));
		};
		expect(at(MAX_DIFF_LINES)).toMatchObject({ added: 2, removed: 2, exact: true });
		expect(at(MAX_DIFF_LINES + 1)).toMatchObject({
			added: MAX_DIFF_LINES + 1,
			removed: MAX_DIFF_LINES + 1,
			exact: false,
		});
	});

	test("the edit distance cap holds at its limit and gives up one past it", () => {
		const half = MAX_EDIT_DISTANCE / 2;
		const pair = (removed: number) =>
			lineDiff(numbered("a", removed).join("\n"), numbered("b", half).join("\n"));
		expect(pair(half)).toMatchObject({ added: half, removed: half, exact: true });
		const past = pair(half + 1);
		expect(past.exact).toBe(false);
		expect(rebuild(past.lines, "remove")).toBe(numbered("a", half + 1).join("\n"));
	});

	test("a known pair costs an exact number of steps", () => {
		const budget = { steps: 100 };
		expect(lineDiff("x", "y", budget).exact).toBe(true);
		expect(budget.steps).toBe(94);
		expect(lineDiff("x", "y", { steps: 6 }).exact).toBe(true);
		expect(lineDiff("x", "y", { steps: 5 }).exact).toBe(false);
	});

	test("a shared budget runs out across two calls", () => {
		const budget = { steps: 9 };
		expect(lineDiff("x", "y", budget).exact).toBe(true);
		const second = lineDiff("x", "y", budget);
		expect(second.exact).toBe(false);
		expect(second.lines.map((l) => l.kind)).toEqual(["remove", "add"]);
		expect(budget.steps).toBe(0);
	});

	test("the default budget is the named one", () => {
		const before = numbered("a", 300).join("\n");
		const after = numbered("b", 300).join("\n");
		const budget = { steps: DEFAULT_DIFF_STEPS };
		expect(lineDiff(before, after, budget)).toEqual(lineDiff(before, after));
	});
});
