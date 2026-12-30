/**
 * The browser notification for a session that stopped working. The flag it watches (`isWorking`
 * going false) flips for a finished turn and a failed one alike, so the words claim only that the
 * session stopped. The agent's own `currentTask` is not used: it is whatever the agent last said.
 */
export interface StoppedSession {
	sessionId: string;
	displayName?: string | null;
	cwd?: string | null;
}

export interface BrowserNotification {
	title: string;
	body?: string;
}

const SHORT_ID_CHARS = 8;
const MAX_PART_CHARS = 80;

/** Control and format characters (bidi overrides, zero-width) stripped, then cut: both come from the sender. */
function clean(text: string): string {
	const stripped = text.replace(/[\p{Cc}\p{Cf}]/gu, "");
	return stripped.length > MAX_PART_CHARS ? `${stripped.slice(0, MAX_PART_CHARS)}…` : stripped;
}

/** The last directory of a POSIX or Windows path, or null when there isn't one. */
function lastDirectory(cwd: string | null | undefined): string | null {
	const segments = (cwd ?? "").split(/[\\/]/).filter((segment) => segment !== "");
	const last = segments.at(-1);
	return last ? clean(last) || null : null;
}

export function turnStoppedNotification(session: StoppedSession): BrowserNotification {
	const name = clean(session.displayName ?? "") || session.sessionId.slice(0, SHORT_ID_CHARS);
	const directory = lastDirectory(session.cwd);
	return directory
		? { title: `${name} stopped`, body: `In ${directory}` }
		: { title: `${name} stopped` };
}

export function turnSettledNotification(session: StoppedSession): BrowserNotification {
	const name = clean(session.displayName ?? "") || session.sessionId.slice(0, SHORT_ID_CHARS);
	const directory = lastDirectory(session.cwd);
	return directory
		? { title: `${name}: your turn`, body: `In ${directory}` }
		: { title: `${name}: your turn` };
}

/** This browser's own choice: "Notify on every turn" replaces the settled "your turn" notification. */
export const NOTIFY_EVERY_TURN_KEY = "agentpulse-notify-every-turn";

export function notifyEveryTurn(): boolean {
	try {
		return window.localStorage.getItem(NOTIFY_EVERY_TURN_KEY) === "true";
	} catch {
		return false;
	}
}

export function setNotifyEveryTurn(on: boolean): void {
	try {
		window.localStorage.setItem(NOTIFY_EVERY_TURN_KEY, on ? "true" : "false");
	} catch {
		// Ignore storage failures: the choice just isn't remembered.
	}
}

export interface HiddenTabState {
	hidden: boolean;
	/** Whether the viewer may be told about this session (`planSessionMessage(...).notify`). */
	inScope: boolean;
	/** For a `turn_settled` frame: the session as the store holds it, undefined when it isn't there. */
	stored?: StoppedSession;
	/** For a `session_updated` frame: whether the previous update of this session had it working. */
	wasWorking?: boolean;
}

export type HiddenTabMessage =
	| { type: "turn_settled" }
	| { type: "session_updated"; session: StoppedSession & { isWorking: boolean } };

/**
 * What a hidden tab shows for one frame. Exactly one notification per turn: "your turn" on the settled frame, or,
 * when this browser opted in to every turn, "stopped" on each working-to-idle change, and nothing from the other.
 */
export function hiddenTabNotification(
	msg: HiddenTabMessage,
	state: HiddenTabState,
	everyTurn: boolean,
): BrowserNotification | null {
	if (!state.hidden || !state.inScope) return null;
	if (msg.type === "turn_settled") {
		return everyTurn || !state.stored ? null : turnSettledNotification(state.stored);
	}
	if (!everyTurn || !state.wasWorking || msg.session.isWorking) return null;
	return turnStoppedNotification(msg.session);
}
