import { parseDate } from "./utils.js";

/**
 * Finished sessions in sections by when they were last active, in the browser's
 * own time zone: Today, Yesterday, a weekday for the rest of the past week, then
 * a section per month. Keyed by last activity, the server's sort key, so as pages
 * load newest first a section only ever grows at the bottom of the list and the
 * sections above it never move.
 */
export type DaySectionKind = "day" | "month" | "unknown";

export interface DaySection<T> {
	key: string;
	label: string;
	kind: DaySectionKind;
	sessions: T[];
	/**
	 * Whether every session of this section is loaded: a later section has
	 * started, or the whole list is in. Only then is its count a fact.
	 */
	complete: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfLocalDay(ms: number): number {
	const d = new Date(ms);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whole local calendar days from `ms` to `now` (0 today, 1 yesterday); DST-safe. */
function daysAgo(ms: number, nowMs: number): number {
	return Math.round((startOfLocalDay(nowMs) - startOfLocalDay(ms)) / DAY_MS);
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

interface Bucket {
	key: string;
	label: string;
	kind: DaySectionKind;
}

/** The section a moment falls in, seen from `nowMs`. */
export function daySectionOf(ms: number, nowMs: number, locale?: string): Bucket {
	if (!Number.isFinite(ms)) return { key: "unknown", label: "Time not recorded", kind: "unknown" };
	const d = new Date(ms);
	const ago = daysAgo(ms, nowMs);
	const dayKey = `d:${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	// A clock a little ahead of ours puts a session "tomorrow": it belongs to today.
	if (ago <= 0) return { key: dayKey, label: "Today", kind: "day" };
	if (ago === 1) return { key: dayKey, label: "Yesterday", kind: "day" };
	if (ago < 7) {
		const label = d.toLocaleDateString(locale, { weekday: "long", month: "short", day: "numeric" });
		return { key: dayKey, label, kind: "day" };
	}
	const now = new Date(nowMs);
	const sameYear = d.getFullYear() === now.getFullYear();
	const month = d.toLocaleDateString(locale, { month: "long" });
	const label =
		sameYear && d.getMonth() === now.getMonth()
			? `Earlier in ${month}`
			: sameYear
				? month
				: `${month} ${d.getFullYear()}`;
	return { key: `m:${d.getFullYear()}-${pad(d.getMonth() + 1)}`, label, kind: "month" };
}

/**
 * Sections in time order, newest first, and within each section newest first.
 * Nothing else reorders a card: not pinning, not status.
 */
export function groupByDay<T extends { lastActivityAt: string }>(
	sessions: readonly T[],
	opts: { nowMs: number; allLoaded: boolean; locale?: string },
): DaySection<T>[] {
	const timed = sessions.map((session, index) => ({
		session,
		index,
		ms: parseDate(session.lastActivityAt),
	}));
	timed.sort((a, b) => {
		const aKnown = Number.isFinite(a.ms);
		const bKnown = Number.isFinite(b.ms);
		if (aKnown !== bKnown) return aKnown ? -1 : 1;
		if (aKnown && bKnown && a.ms !== b.ms) return b.ms - a.ms;
		return a.index - b.index;
	});
	const sections: DaySection<T>[] = [];
	for (const { session, ms } of timed) {
		const bucket = daySectionOf(ms, opts.nowMs, opts.locale);
		const last = sections[sections.length - 1];
		if (last && last.key === bucket.key) last.sessions.push(session);
		else sections.push({ ...bucket, sessions: [session], complete: true });
	}
	const last = sections[sections.length - 1];
	if (last) last.complete = opts.allLoaded;
	return sections;
}

/** How long a session ran, start to last activity: "ran 42m", "ran 2h 5m", "ran under a minute". */
export function ranFor(startedAt: string, lastActivityAt: string): string | null {
	const ms = parseDate(lastActivityAt) - parseDate(startedAt);
	if (!Number.isFinite(ms) || ms < 0) return null;
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "ran under a minute";
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days >= 1) return hours % 24 ? `ran ${days}d ${hours % 24}h` : `ran ${days}d`;
	if (hours >= 1) return minutes % 60 ? `ran ${hours}h ${minutes % 60}m` : `ran ${hours}h`;
	return `ran ${minutes}m`;
}

/**
 * The time a card shows inside a section: the clock time within a day ("3:42 PM"),
 * the date within a month ("Dec 14"), with how long it ran. The section header
 * already says which day.
 */
export function sectionTimeLabel(
	session: { startedAt: string; lastActivityAt: string },
	kind: DaySectionKind,
	locale?: string,
): string | null {
	const ms = parseDate(session.lastActivityAt);
	if (!Number.isFinite(ms)) return null;
	const d = new Date(ms);
	const when =
		kind === "month"
			? d.toLocaleDateString(locale, { month: "short", day: "numeric" })
			: d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	const ran = ranFor(session.startedAt, session.lastActivityAt);
	return ran ? `${when} · ${ran}` : when;
}

/** The full local date and time, for a tooltip. */
export function fullLocalTime(value: string, locale?: string): string {
	const ms = parseDate(value);
	if (!Number.isFinite(ms)) return value;
	return new Date(ms).toLocaleString(locale, {
		weekday: "short",
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}
