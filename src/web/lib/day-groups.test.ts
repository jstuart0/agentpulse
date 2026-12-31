import { describe, expect, test } from "bun:test";
import { daySectionOf, groupByDay, ranFor, sectionTimeLabel } from "./day-groups.js";

// Local-time constructors, so the tests mean the same in any time zone.
const local = (y: number, m: number, d: number, h = 12, min = 0) =>
	new Date(y, m - 1, d, h, min).getTime();
const NOW = local(2026, 12, 31, 9, 30); // a Thursday
const at = (ms: number) => new Date(ms).toISOString();

describe("daySectionOf", () => {
	test("today, yesterday, weekdays for the past week, then months", () => {
		const label = (ms: number) => daySectionOf(ms, NOW, "en-US").label;
		expect(label(local(2026, 12, 31, 0, 5))).toBe("Today");
		expect(label(local(2026, 12, 30, 23, 59))).toBe("Yesterday");
		expect(label(local(2026, 12, 29))).toBe("Tuesday, Dec 29");
		expect(label(local(2026, 12, 25))).toBe("Friday, Dec 25");
		expect(label(local(2026, 12, 24))).toBe("Earlier in December");
		expect(label(local(2026, 11, 3))).toBe("November");
		expect(label(local(2025, 11, 3))).toBe("November 2025");
	});

	test("a moment slightly in the future reads as today; no time is its own section", () => {
		expect(daySectionOf(NOW + 60_000, NOW).label).toBe("Today");
		expect(daySectionOf(Number.NaN, NOW).kind).toBe("unknown");
	});

	test("early in a month, the previous days of last week keep their weekday", () => {
		const now = local(2027, 1, 2, 8);
		expect(daySectionOf(local(2026, 12, 29), now, "en-US").label).toBe("Tuesday, Dec 29");
		expect(daySectionOf(local(2026, 12, 20), now, "en-US").label).toBe("December 2026");
	});
});

describe("groupByDay", () => {
	const s = (id: string, ms: number, extra: Record<string, unknown> = {}) => ({
		id,
		lastActivityAt: at(ms),
		...extra,
	});

	test("sections newest first and cards newest first, pinning ignored", () => {
		const groups = groupByDay(
			[
				s("old", local(2026, 11, 2)),
				s("today-early", local(2026, 12, 31, 1), { isPinned: true }),
				s("yesterday", local(2026, 12, 30)),
				s("today-late", local(2026, 12, 31, 9)),
			],
			{ nowMs: NOW, allLoaded: true, locale: "en-US" },
		);
		expect(groups.map((g) => g.label)).toEqual(["Today", "Yesterday", "November"]);
		expect(groups[0].sessions.map((x) => x.id)).toEqual(["today-late", "today-early"]);
	});

	test("only the last section can be incomplete while more pages are to come", () => {
		const rows = [s("a", local(2026, 12, 31, 8)), s("b", local(2026, 12, 30))];
		expect(groupByDay(rows, { nowMs: NOW, allLoaded: false }).map((g) => g.complete)).toEqual([
			true,
			false,
		]);
		expect(groupByDay(rows, { nowMs: NOW, allLoaded: true }).map((g) => g.complete)).toEqual([
			true,
			true,
		]);
	});

	test("a page appended later only grows the bottom section or adds new ones below", () => {
		const first = [s("a", local(2026, 12, 31, 8)), s("b", local(2026, 12, 30, 20))];
		const second = [...first, s("c", local(2026, 12, 30, 10)), s("d", local(2026, 12, 1))];
		const before = groupByDay(first, { nowMs: NOW, allLoaded: false }).map((g) => g.key);
		const after = groupByDay(second, { nowMs: NOW, allLoaded: true }).map((g) => g.key);
		expect(after.slice(0, before.length)).toEqual(before);
	});

	test("a timestamp that can't be read goes last instead of breaking the order", () => {
		const groups = groupByDay(
			[{ id: "x", lastActivityAt: "garbage" }, s("a", local(2026, 12, 31, 8))],
			{ nowMs: NOW, allLoaded: true },
		);
		expect(groups.map((g) => g.kind)).toEqual(["day", "unknown"]);
	});
});

describe("card time", () => {
	test("how long a session ran", () => {
		const start = local(2026, 12, 31, 8);
		expect(ranFor(at(start), at(start + 30_000))).toBe("ran under a minute");
		expect(ranFor(at(start), at(start + 42 * 60_000))).toBe("ran 42m");
		expect(ranFor(at(start), at(start + 125 * 60_000))).toBe("ran 2h 5m");
		expect(ranFor(at(start), at(start + 26 * 60 * 60_000))).toBe("ran 1d 2h");
		expect(ranFor(at(start), at(start + 60 * 60_000))).toBe("ran 1h");
		expect(ranFor(at(start), at(start + 48 * 60 * 60_000))).toBe("ran 2d");
		expect(ranFor(at(start + 1), at(start))).toBeNull();
	});

	test("clock time inside a day, the date inside a month", () => {
		const session = {
			startedAt: at(local(2026, 12, 31, 15)),
			lastActivityAt: at(local(2026, 12, 31, 15, 42)),
		};
		expect(sectionTimeLabel(session, "day", "en-US")).toBe("3:42 PM · ran 42m");
		expect(sectionTimeLabel(session, "month", "en-US")).toBe("Dec 31 · ran 42m");
	});
});
