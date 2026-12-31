import {
	DEFAULT_RECENT_WINDOW,
	type RecentWindow,
	isRecentWindow,
} from "../../shared/session-state.js";
import type { StatsWithTabs } from "./dashboard-counts.js";

/**
 * The Recent tab: finished sessions last active within a window (24 hours, 7 days
 * or 30 days), counted and listed by the server. Every word it says lives here.
 */

const RECENT_WINDOW_BASE = "agentpulse.dashboard.recentWindow";

/** Stored per person, like the grouping, so a shared browser doesn't carry one person's choice to the next. */
export function recentWindowStorageKey(userId: string | null): string {
	return `${RECENT_WINDOW_BASE}.${userId ?? "anonymous"}`;
}

export function parseRecentWindow(raw: string | null): RecentWindow {
	return raw !== null && isRecentWindow(raw) ? raw : DEFAULT_RECENT_WINDOW;
}

/** The control's labels. */
export const RECENT_WINDOW_LABEL: Record<RecentWindow, string> = {
	"24h": "24 hours",
	"7d": "7 days",
	"30d": "30 days",
};

/** "the last 24 hours", for sentences. */
export function windowPhrase(window: RecentWindow): string {
	return `the last ${RECENT_WINDOW_LABEL[window]}`;
}

/** The Recent tab is offered only where the server counts it (an older server sends no recentCounts). */
export function recentTabAvailable(stats: StatsWithTabs | null): boolean {
	return stats?.recentCounts !== undefined;
}

/**
 * The tab the page shows for the one the person picked: Recent falls back to
 * Completed where it can't be offered (Classic, or a server that doesn't count it),
 * but not while the counts are still on their way.
 */
export function effectiveTab(
	picked: string,
	input: { current: boolean; stats: StatsWithTabs | null },
): string {
	if (picked !== "recent") return picked;
	if (!input.current) return "completed";
	if (input.stats !== null && !recentTabAvailable(input.stats)) return "completed";
	return picked;
}

export function recentCount(stats: StatsWithTabs | null, window: RecentWindow): number | undefined {
	return stats?.recentCounts?.[window];
}

/** The line under the tabs: what the list is, in one sentence. */
export function recentHint(window: RecentWindow): string {
	return `Sessions that finished in ${windowPhrase(window)}, by when they were last active.`;
}

/** Said (politely) when the window changes and its count is known. */
export function recentAnnouncement(window: RecentWindow, count: number | undefined): string {
	if (count === undefined) return `Showing sessions that finished in ${windowPhrase(window)}.`;
	if (count === 0) return `No sessions finished in ${windowPhrase(window)}.`;
	return `${count} ${count === 1 ? "session" : "sessions"} finished in ${windowPhrase(window)}.`;
}

/** Under a Recent list that doesn't hold every finished session: where the rest are. */
export function recentOlderNote(input: {
	window: RecentWindow;
	recent: number | undefined;
	completed: number | undefined;
}): string | null {
	if (input.recent === undefined || input.completed === undefined) return null;
	const older = input.completed - input.recent;
	if (older <= 0) return null;
	return `${older} older finished ${older === 1 ? "session is" : "sessions are"} on the Completed tab.`;
}
