import { describe, expect, test } from "bun:test";
import {
	DAY_MS,
	addDays,
	dayWindow,
	localDate,
	localHour,
	nextEffectiveFrom,
	planZoneChange,
	scheduledStartMs,
	subjectOffsetMinutes,
	todayAndYesterday,
	zoneForDate,
	zoneInForce,
} from "./day-window.js";

const at = (iso: string) => Date.parse(iso);

describe("day windows", () => {
	test("window is half-open", () => {
		const w = dayWindow("2026-03-10", "UTC");
		expect(w).toEqual({ start: at("2026-03-10T00:00:00Z"), end: at("2026-03-11T00:00:00Z") });
		if (!w) return;
		expect(localDate(w.start, "UTC")).toBe("2026-03-10");
		expect(localDate(w.end, "UTC")).toBe("2026-03-11");
		expect(localDate(w.end - 1, "UTC")).toBe("2026-03-10");
	});

	test("one ms before midnight is the earlier date", () => {
		const zone = "America/New_York";
		const w = dayWindow("2026-06-15", zone);
		expect(w).not.toBeNull();
		if (!w) return;
		expect(localDate(w.end - 1, zone)).toBe("2026-06-15");
		expect(localDate(w.end, zone)).toBe("2026-06-16");
		expect(localDate(w.start - 1, zone)).toBe("2026-06-14");
	});

	test("midnight formats as hour 0, never 24", () => {
		const w = dayWindow("2026-06-15", "Europe/Berlin");
		if (!w) throw new Error("no window");
		expect(localHour(w.start, "Europe/Berlin")).toBe(0);
		expect(localHour(w.start - 1, "Europe/Berlin")).toBe(23);
	});

	test("America/Santiago date with no midnight", () => {
		// Chile moved its clocks from 24:00 to 01:00 on 2022-09-11: that date starts at 01:00 and lasts 23 hours.
		const zone = "America/Santiago";
		const w = dayWindow("2022-09-11", zone);
		expect(w).not.toBeNull();
		if (!w) return;
		expect(localDate(w.start, zone)).toBe("2022-09-11");
		expect(localHour(w.start, zone)).toBe(1);
		expect(localDate(w.start - 1, zone)).toBe("2022-09-10");
		expect(w.end - w.start).toBe(23 * 3_600_000);
	});

	test("Pacific/Apia 2011-12-30 has no window", () => {
		expect(dayWindow("2011-12-30", "Pacific/Apia")).toBeNull();
		const before = dayWindow("2011-12-29", "Pacific/Apia");
		const after = dayWindow("2011-12-31", "Pacific/Apia");
		expect(before).not.toBeNull();
		expect(after).not.toBeNull();
		if (before && after) expect(after.start).toBe(before.end);
	});

	test("23 and 25 hour days", () => {
		const ny = "America/New_York";
		const spring = dayWindow("2026-03-08", ny);
		const autumn = dayWindow("2026-11-01", ny);
		expect(spring ? spring.end - spring.start : 0).toBe(23 * 3_600_000);
		expect(autumn ? autumn.end - autumn.start : 0).toBe(25 * 3_600_000);
		const plain = dayWindow("2026-06-01", ny);
		expect(plain ? plain.end - plain.start : 0).toBe(DAY_MS);
	});

	test("consecutive dates tile the line: each window ends where the next begins", () => {
		const zone = "Europe/London";
		let previous = dayWindow("2026-10-20", zone);
		for (let i = 1; i < 15; i++) {
			const next = dayWindow(addDays("2026-10-20", i), zone);
			if (!previous || !next) throw new Error("window missing");
			expect(next.start).toBe(previous.end);
			previous = next;
		}
	});
});

describe("zone history", () => {
	const rows = [
		{ effectiveFrom: "2026-01-01", timezone: "UTC" },
		{ effectiveFrom: "2026-03-10", timezone: "Asia/Tokyo" },
	];

	test("the zone for a date is the row with the largest effective_from at or before it", () => {
		expect(zoneForDate(rows, "2025-12-31")).toBeNull();
		expect(zoneForDate(rows, "2026-01-01")).toBe("UTC");
		expect(zoneForDate(rows, "2026-03-09")).toBe("UTC");
		expect(zoneForDate(rows, "2026-03-10")).toBe("Asia/Tokyo");
		expect(zoneForDate(rows, "2027-01-01")).toBe("Asia/Tokyo");
	});

	test("a change takes effect the next day in the old zone", () => {
		const now = at("2026-03-05T22:00:00Z"); // 2026-03-05 in UTC; 2026-03-06 07:00 in Tokyo
		const plan = planZoneChange(
			[{ effectiveFrom: "2026-01-01", timezone: "UTC" }],
			"Asia/Tokyo",
			now,
		);
		expect(plan?.deleteAfter).toBe("2026-03-05");
		expect(plan?.insert).toEqual({ effectiveFrom: "2026-03-06", timezone: "Asia/Tokyo" });
		expect(nextEffectiveFrom("UTC", now)).toBe("2026-03-06");
	});

	test("a second change before the effective date keeps the zone in force", () => {
		const first = at("2026-03-05T22:00:00Z");
		const afterFirst = [
			{ effectiveFrom: "2026-01-01", timezone: "UTC" },
			{ effectiveFrom: "2026-03-06", timezone: "Asia/Tokyo" },
		];
		expect(zoneInForce(afterFirst, first)?.timezone).toBe("UTC");
		const second = planZoneChange(afterFirst, "America/Chicago", first + 3_600_000);
		// The pending Tokyo row (after 2026-03-05) is deleted and replaced; UTC stays in force.
		expect(second?.deleteAfter).toBe("2026-03-05");
		expect(second?.insert).toEqual({ effectiveFrom: "2026-03-06", timezone: "America/Chicago" });
		// Choosing the zone already in force only cancels the pending change.
		const cancel = planZoneChange(afterFirst, "UTC", first + 3_600_000);
		expect(cancel).toEqual({ deleteAfter: "2026-03-05", insert: null });
	});

	test("the first day after a zone change has exactly one yesterday", () => {
		const rows2 = [
			{ effectiveFrom: "2026-01-01", timezone: "UTC" },
			{ effectiveFrom: "2026-03-06", timezone: "Asia/Tokyo" },
		];
		expect(todayAndYesterday(rows2, at("2026-03-05T12:00:00Z"))).toEqual({
			today: "2026-03-05",
			yesterday: "2026-03-04",
		});
		// UTC reaches 2026-03-06 at 00:00Z; from then Tokyo is in force, and Tokyo's date is 2026-03-06 (09:00).
		expect(todayAndYesterday(rows2, at("2026-03-06T00:00:00Z"))).toEqual({
			today: "2026-03-06",
			yesterday: "2026-03-05",
		});
	});

	test("UTC+14 to UTC-11 leaves the stated gap", () => {
		const east = "Pacific/Kiritimati"; // UTC+14
		const west = "Pacific/Pago_Pago"; // UTC-11
		const lastOld = dayWindow("2026-06-10", east);
		const firstNew = dayWindow("2026-06-11", west);
		if (!lastOld || !firstNew) throw new Error("window missing");
		const gap = firstNew.start - lastOld.end;
		expect(gap).toBe(25 * 3_600_000);
		expect(gap).toBeGreaterThan(0);
	});

	test("UTC-11 to UTC+14 leaves the stated overlap", () => {
		const west = "Pacific/Pago_Pago";
		const east = "Pacific/Kiritimati";
		const lastOld = dayWindow("2026-06-10", west);
		const firstNew = dayWindow("2026-06-11", east);
		if (!lastOld || !firstNew) throw new Error("window missing");
		const overlap = lastOld.end - firstNew.start;
		expect(overlap).toBe(25 * 3_600_000);
		expect(overlap).toBeGreaterThan(0);
	});
});

describe("schedule start", () => {
	test("the start is local midnight of the next date plus 30 minutes plus a stable offset under an hour", () => {
		const zone = "Europe/Berlin";
		const w = dayWindow("2026-06-15", zone);
		const start = scheduledStartMs("user:a", "2026-06-15", zone);
		const offset = subjectOffsetMinutes("user:a");
		expect(offset).toBeGreaterThanOrEqual(0);
		expect(offset).toBeLessThan(60);
		expect(start).toBe((w?.end ?? 0) + (30 + offset) * 60_000);
		expect(scheduledStartMs("user:a", "2026-06-15", zone)).toBe(start);
		expect(scheduledStartMs("user:b", "2026-06-15", zone)).not.toBeNull();
	});

	test("a date the zone skipped has no start", () => {
		expect(scheduledStartMs("user:a", "2011-12-30", "Pacific/Apia")).toBeNull();
	});
});

describe("window memo", () => {
	test("the same (zone, date) is computed once", () => {
		const first = dayWindow("2033-03-09", "America/New_York");
		expect(first).not.toBeNull();
		expect(dayWindow("2033-03-09", "America/New_York")).toBe(first);
		expect(dayWindow("2033-03-09", "Asia/Tokyo")).not.toBe(first);
	});
});
