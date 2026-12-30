import { describe, expect, test } from "bun:test";
import { WS_DOT_LABELS, WS_DOT_SHORT, formatWhen, plural, toolCountLabel } from "./display-text.js";

describe("plural and toolCountLabel", () => {
	const cases: Array<[number, string]> = [
		[0, "0 tools"],
		[1, "1 tool"],
		[2, "2 tools"],
		[1200, "1200 tools"],
	];
	for (const [n, expected] of cases) {
		test(`${n} -> ${expected}`, () => expect(toolCountLabel(n)).toBe(expected));
	}
	test("irregular plurals", () => {
		expect(plural(1, "entry", "entries")).toBe("1 entry");
		expect(plural(3, "entry", "entries")).toBe("3 entries");
	});
});

describe("formatWhen", () => {
	const cases: Array<[string | null | undefined, string]> = [
		["2026-12-30T12:00:00.000Z", "Dec 30, 2026, 12:00 PM"],
		["2026-12-30 09:05:00", "Dec 30, 2026, 9:05 AM"],
		["2026-12-30T12:00:00+00:00", "Dec 30, 2026, 12:00 PM"],
		["not a date", "not a date"],
		["", ""],
		[null, ""],
		[undefined, ""],
	];
	for (const [input, expected] of cases) {
		// ICU versions differ on ", " vs " at " between the date and the time
		test(`${String(input)} -> ${expected}`, () =>
			expect(formatWhen(input, "en-US", "UTC").replace(" at ", ", ")).toBe(expected));
	}
	test("never shows the raw ISO form for a valid time", () => {
		expect(formatWhen("2026-12-30T12:00:00.000Z", "en-US", "UTC")).not.toContain("T12");
	});
});

describe("WS_DOT_LABELS", () => {
	test("every connection state has its own non-empty words", () => {
		const labels = Object.values(WS_DOT_LABELS);
		expect(labels).toHaveLength(3);
		expect(new Set(labels).size).toBe(3);
		for (const label of labels) expect(label.length).toBeGreaterThan(5);
	});
});

describe("WS_DOT_SHORT", () => {
	test("the mobile bar says something in words whenever live updates are not on, and nothing when they are", () => {
		expect(WS_DOT_SHORT.connected).toBeNull();
		expect(WS_DOT_SHORT.reconnecting).toBe("Reconnecting");
		expect(WS_DOT_SHORT.paused).toBeTruthy();
	});
});
