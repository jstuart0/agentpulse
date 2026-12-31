/**
 * Small display rules shared by several components (the "Low" batch of the UI usability audit): a date a person
 * can read, a count with the right noun, and the words for the live-updates dot. Pure, so each is a table test.
 */
import { parseStoredTimestamp } from "../../shared/timestamp.js";

/** "1 tool", "2 tools". */
export function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

export const toolCountLabel = (n: number) => plural(n, "tool");

/**
 * The chip a session card shows for how the session runs (audit M3). A session AgentPulse only watches is the
 * normal case and says nothing; only the exception, a session AgentPulse started, is named.
 */
export const LAUNCHED_HERE_LABEL = "Launched here";
export function modeChipText(style: { mode: string }): string | null {
	return style.mode === "observed" ? null : LAUNCHED_HERE_LABEL;
}

/**
 * "30 Dec 2026, 12:00" in the viewer's own zone and language, for a stored timestamp (ISO, or the bare SQLite form).
 * A value that doesn't parse is returned as it came, never hidden. `locale` and `timeZone` are for tests.
 */
export function formatWhen(
	stored: string | null | undefined,
	locale?: string,
	timeZone?: string,
): string {
	if (!stored) return "";
	const ms = parseStoredTimestamp(stored);
	if (ms === null) return stored;
	return new Intl.DateTimeFormat(locale, {
		day: "numeric",
		month: "short",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZone,
	}).format(new Date(ms));
}

export type WsConnectionState = "connected" | "reconnecting" | "paused";

/** What the mobile header's dot says to a screen reader and in a tooltip; the desktop chip says the same in words. */
export const WS_DOT_LABELS: Record<WsConnectionState, string> = {
	connected: "Live updates on",
	reconnecting: "Reconnecting to live updates",
	paused: "Live updates paused, refreshing by polling",
};

/** The words drawn beside the mobile dot when live updates are not on (null: connected, nothing to say). */
export const WS_DOT_SHORT: Record<WsConnectionState, string | null> = {
	connected: null,
	reconnecting: "Reconnecting",
	paused: "Updates paused",
};
