import { RECENT_WINDOWS, type RecentWindow } from "../../shared/session-state.js";
import { windowPhrase } from "./dashboard-recent.js";

/** The empty Recent tab's words and ways out (only the lazy finished-work chunk reads these). */

/** The next wider window, or null at the widest. */
export function widerWindow(window: RecentWindow): RecentWindow | null {
	const i = RECENT_WINDOWS.indexOf(window);
	return i >= 0 && i < RECENT_WINDOWS.length - 1 ? RECENT_WINDOWS[i + 1] : null;
}

export interface RecentEmpty {
	heading: string;
	body: string;
	/** Widen to this window. */
	widen: RecentWindow | null;
	/** Offer the Completed tab: there are finished sessions older than every window. */
	seeAllCompleted: boolean;
}

/** What an empty Recent tab says, and the ways out it offers. */
export function recentEmptyState(input: {
	window: RecentWindow;
	search: string;
	/** Every finished session in the scope (the Completed tab's count). */
	completedTotal: number | undefined;
}): RecentEmpty {
	const query = input.search.trim();
	const widen = widerWindow(input.window);
	const heading = query
		? `No matches for "${query}" in ${windowPhrase(input.window)}`
		: `Nothing finished in ${windowPhrase(input.window)}`;
	const body = widen
		? `Widen to ${windowPhrase(widen)}, or see everything that has finished.`
		: "Everything that has finished is on the Completed tab.";
	return {
		heading,
		body,
		widen,
		seeAllCompleted: (input.completedTotal ?? 0) > 0 || query.length > 0,
	};
}
