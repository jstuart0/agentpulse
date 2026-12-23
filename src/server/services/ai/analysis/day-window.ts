/**
 * Day windows and the time-zone history of the daily work log (AGEN-166, W4-W5). Pure: no database, no clock, no
 * imports from the rest of the server. A "date" is a `YYYY-MM-DD` string in some zone; its window is the half-open
 * instant range `[start, end)` that the zone's wall clock spends on that date, so a 23 or 25 hour day, and a day that
 * starts at 01:00 because midnight was skipped, are exact. A date a zone skipped entirely has no window.
 *
 * `localDate` is monotone in time, so the first instant of a date is found by bisection on it. That needs no
 * offset tables and no guess about daylight saving: whatever the platform's time-zone data says is what is used.
 */
import { createHash } from "node:crypto";

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
	let found = formatters.get(zone);
	if (!found) {
		found = new Intl.DateTimeFormat("en-GB", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			hourCycle: "h23",
		});
		formatters.set(zone, found);
	}
	return found;
}

function partsAt(ms: number, zone: string): { date: string; hour: number } {
	const parts = formatterFor(zone).formatToParts(new Date(ms));
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
	return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** The wall-clock date in `zone` at instant `ms`. Midnight is hour 0 of the new date, never hour 24 of the old. */
export function localDate(ms: number, zone: string): string {
	return partsAt(ms, zone).date;
}

/** The wall-clock hour (0 to 23) in `zone` at instant `ms`. */
export function localHour(ms: number, zone: string): number {
	return partsAt(ms, zone).hour;
}

/** `date` plus `days` calendar days (negative goes back). Pure calendar arithmetic, no zone. */
export function addDays(date: string, days: number): string {
	const [y, m, d] = date.split("-").map(Number);
	return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

/** The first instant at which the wall clock in `zone` reads `date` or later. */
function firstInstantOnOrAfter(date: string, zone: string): number {
	const [y, m, d] = date.split("-").map(Number);
	const utcMidnight = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
	// Every zone is within UTC-12..UTC+14 and at most an hour of daylight shift: 30 h either side brackets it.
	let lo = utcMidnight - 30 * 3_600_000;
	let hi = utcMidnight + 30 * 3_600_000;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (localDate(mid, zone) >= date) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

export interface DayWindow {
	/** Inclusive. */
	start: number;
	/** Exclusive: the start of the next date. */
	end: number;
}

/** The window of `date` in `zone`, or null when the zone skipped that date entirely (Pacific/Apia, 2011-12-30). */
export function dayWindow(date: string, zone: string): DayWindow | null {
	const key = `${zone}|${date}`;
	const known = windowCache.get(key);
	if (known !== undefined) return known;
	const start = firstInstantOnOrAfter(date, zone);
	const computed =
		localDate(start, zone) === date
			? { start, end: firstInstantOnOrAfter(addDays(date, 1), zone) }
			: null;
	// A window is a fact of the calendar, so it is kept: the scheduler asks the same few (zone, date) pairs for
	// every person every tick, and each answer costs a search over Intl formatting.
	if (windowCache.size >= WINDOW_CACHE_MAX) windowCache.clear();
	windowCache.set(key, computed);
	return computed;
}

const WINDOW_CACHE_MAX = 512;
const windowCache = new Map<string, DayWindow | null>();

// ── zone history ────────────────────────────────────────────────────────────

export interface ZoneRow {
	/** The first date, in this row's own zone, on which it applies. */
	effectiveFrom: string;
	timezone: string;
}

function ascending(rows: readonly ZoneRow[]): ZoneRow[] {
	return [...rows].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
}

/** The zone for date D: the row with the largest `effectiveFrom` at or before D; null before the first row. */
export function zoneForDate(rows: readonly ZoneRow[], date: string): string | null {
	let found: string | null = null;
	for (const row of ascending(rows)) {
		if (row.effectiveFrom <= date) found = row.timezone;
		else break;
	}
	return found;
}

/**
 * The row in force at instant `nowMs`. Walks forward: a later row takes over once the zone in force has reached
 * that row's `effectiveFrom` on its own wall clock. Null with no rows.
 */
export function zoneInForce(rows: readonly ZoneRow[], nowMs: number): ZoneRow | null {
	const sorted = ascending(rows);
	let current = sorted[0] ?? null;
	if (!current) return null;
	for (const next of sorted.slice(1)) {
		if (localDate(nowMs, current.timezone) >= next.effectiveFrom) current = next;
		else break;
	}
	return current;
}

/**
 * Today and yesterday for a person (R3-M1). Today is the date in the zone in force if that is earlier than a pending
 * change's `effectiveFrom`, else the date in the new zone. Yesterday is today minus one day, so the first day after
 * a change has exactly one yesterday.
 */
export function todayAndYesterday(
	rows: readonly ZoneRow[],
	nowMs: number,
): { today: string; yesterday: string } | null {
	const row = zoneInForce(rows, nowMs);
	if (!row) return null;
	const today = localDate(nowMs, row.timezone);
	return { today, yesterday: addDays(today, -1) };
}

/** A change made now takes effect from the next date in the zone in force now. */
export function nextEffectiveFrom(currentZone: string, nowMs: number): string {
	return addDays(localDate(nowMs, currentZone), 1);
}

export interface ZoneChangePlan {
	/** Delete every row with `effectiveFrom` after this date (a pending change being replaced). */
	deleteAfter: string;
	/** The row to add; null when the new zone is the one already in force. */
	insert: ZoneRow | null;
}

/**
 * What a zone change made now does (W4). Any pending row is replaced; the zone in force is untouched. Choosing the
 * zone already in force just cancels a pending change.
 */
export function planZoneChange(
	rows: readonly ZoneRow[],
	newZone: string,
	nowMs: number,
): ZoneChangePlan | null {
	const inForce = zoneInForce(rows, nowMs);
	if (!inForce) return null;
	const deleteAfter = localDate(nowMs, inForce.timezone);
	if (newZone === inForce.timezone) return { deleteAfter, insert: null };
	return {
		deleteAfter,
		insert: { effectiveFrom: nextEffectiveFrom(inForce.timezone, nowMs), timezone: newZone },
	};
}

// ── schedule ────────────────────────────────────────────────────────────────

/** Minutes after 00:30 that a subject's run starts, spread over an hour so people don't all start at once. */
export function subjectOffsetMinutes(subject: string): number {
	return createHash("sha256").update(subject).digest().readUInt32BE(0) % 60;
}

/**
 * When the run for `date` first becomes due: the window's end (the next local midnight), plus 30 minutes, plus the
 * subject's offset. Null when the zone has no such date.
 */
export function scheduledStartMs(subject: string, date: string, zone: string): number | null {
	const window = dayWindow(date, zone);
	if (!window) return null;
	return window.end + (30 + subjectOffsetMinutes(subject)) * 60_000;
}

export { DAY_MS };
