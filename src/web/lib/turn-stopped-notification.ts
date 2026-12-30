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

/** This browser's own choice: a "New session" notification for every session that starts. Off until chosen. */
export const NOTIFY_NEW_SESSION_KEY = "agentpulse-notify-new-session";

function readLocalFlag(key: string): boolean {
	try {
		return window.localStorage.getItem(key) === "true";
	} catch {
		return false;
	}
}

function writeLocalFlag(key: string, on: boolean): void {
	try {
		window.localStorage.setItem(key, on ? "true" : "false");
	} catch {
		// Ignore storage failures: the choice just isn't remembered.
	}
}

export const notifyEveryTurn = (): boolean => readLocalFlag(NOTIFY_EVERY_TURN_KEY);
export const setNotifyEveryTurn = (on: boolean): void => writeLocalFlag(NOTIFY_EVERY_TURN_KEY, on);
export const notifyNewSession = (): boolean => readLocalFlag(NOTIFY_NEW_SESSION_KEY);
export const setNotifyNewSession = (on: boolean): void =>
	writeLocalFlag(NOTIFY_NEW_SESSION_KEY, on);

export type BlockedKind = "permission" | "watcher";

/**
 * A session that can't go on until the person acts. On by default and independent of "Notify on every turn":
 * this is the one alert a hidden tab must never lose.
 */
export function blockedNotification(
	kind: BlockedKind,
	session: StoppedSession,
	state: { hidden: boolean; inScope: boolean },
): BrowserNotification | null {
	if (!state.hidden || !state.inScope) return null;
	const name = clean(session.displayName ?? "") || session.sessionId.slice(0, SHORT_ID_CHARS);
	const directory = lastDirectory(session.cwd);
	const title = kind === "permission" ? `${name} needs your approval` : `${name} needs your reply`;
	return directory ? { title, body: `In ${directory}` } : { title };
}

interface WaitShape {
	sessionId: string;
	metadata?: Record<string, unknown> | null;
}

const BLOCKED_TRACKER_LIMIT = 1000;

/**
 * Remembers which waits were already announced, so one wait gives one notification however many times its
 * session is redelivered. A permission wait is announced only when an id appears that the previous update
 * didn't have, or when the anonymous count goes up: resolving one of two waits is not a new wait. Watcher
 * request ids are remembered as seen in every tab state, and only an id never seen is announced.
 */
export function createBlockedTracker() {
	const permission = new Map<string, { ids: Set<string>; anon: number }>();
	const watcher = new Set<string>();
	return {
		/** True when this update opens a wait not announced before. Call it for every update, hidden tab or not. */
		permissionOpened(session: WaitShape): boolean {
			const wait = session.metadata?.permissionWait as
				| { ids?: unknown; anon?: unknown }
				| null
				| undefined;
			const ids = new Set(Array.isArray(wait?.ids) ? wait.ids.map(String) : []);
			const anon = typeof wait?.anon === "number" && wait.anon > 0 ? wait.anon : 0;
			const before = permission.get(session.sessionId);
			if (ids.size === 0 && anon === 0) {
				permission.delete(session.sessionId);
				return false;
			}
			permission.delete(session.sessionId);
			permission.set(session.sessionId, { ids, anon });
			if (permission.size > BLOCKED_TRACKER_LIMIT) {
				const oldest = permission.keys().next().value;
				if (oldest !== undefined) permission.delete(oldest);
			}
			if (!before) return true;
			const added = [...ids].some((id) => !before.ids.has(id));
			return added || anon > before.anon;
		},
		/** Marks every id seen and returns those never seen before, in the order given. */
		unseenWatcherIds(requestIds: readonly string[]): string[] {
			const fresh: string[] = [];
			for (const id of requestIds) {
				if (watcher.has(id)) continue;
				watcher.add(id);
				fresh.push(id);
				if (watcher.size > BLOCKED_TRACKER_LIMIT) {
					const oldest = watcher.values().next().value;
					if (oldest !== undefined) watcher.delete(oldest);
				}
			}
			return fresh;
		},
	};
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
