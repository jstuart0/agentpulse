import type { Inbox, Session } from "../../shared/types.js";
/**
 * What a hidden dashboard tab says, and when: the settled "your turn", a permission wait or watcher request
 * that needs the person, and (opt-in) every turn and every new session. It is its own chunk, loaded on first
 * use, so the main bundle doesn't carry it; `useWebSocket` talks to it through `createHiddenTabAlerts`.
 */
import type { SessionMessagePlan, SocketContext } from "../hooks/ws-owner-filter.js";
import { useSessionStore } from "../stores/session-store.js";
import { request } from "./api.js";
import {
	blockedNotification,
	createBlockedTracker,
	hiddenTabNotification,
	notifyEveryTurn,
	notifyNewSession,
} from "./turn-stopped-notification.js";

/** Sessions remembered from the live frames, which arrive whether or not the list shows them. */
const KNOWN_SESSIONS_LIMIT = 500;
/** A request opened this long before the tab hid still counts as new: server and browser clocks differ a little. */
const BASELINE_SKEW_MS = 1000;

/** Inbox reads for watcher requests are at most this often per tab. */
export const INBOX_READ_MIN_GAP_MS = 2000;
/** A failed inbox read is tried once more after this. */
export const INBOX_RETRY_MS = 5000;
let inboxReadGapMs = INBOX_READ_MIN_GAP_MS;
let inboxRetryMs = INBOX_RETRY_MS;
/** Test seam: a shorter retry delay. */
export function _setInboxRetryForTest(ms: number): void {
	inboxRetryMs = ms;
}
/** Test seam: a shorter gap so a burst can be shown to coalesce without waiting seconds. */
export function _setInboxReadGapForTest(ms: number): void {
	inboxReadGapMs = ms;
}

function notificationsGranted(): boolean {
	return "Notification" in window && Notification.permission === "granted";
}

function sendNotification(title: string, body?: string) {
	if (!("Notification" in window)) return;
	if (Notification.permission === "granted") {
		new Notification(title, { body, icon: "/assets/agentpulse-social.jpg" });
	}
}

export interface HiddenTabAlertDeps {
	/** What the dashboard is showing and who is looking, read when a frame arrives. */
	context: () => SocketContext;
	plan: (session: Session, wasInStore: boolean, ctx: SocketContext) => SessionMessagePlan;
}

export function createHiddenTabAlerts({ context, plan }: HiddenTabAlertDeps) {
	const working = new Map<string, boolean>();
	// The latest frame of each session, kept apart from the filtered list: a session the view leaves out
	// (another machine, another owner's tab) can still be the viewer's own and still need them.
	const known = new Map<string, Session>();
	const blocked = createBlockedTracker();
	const gate: {
		inFlight: boolean;
		trailing: boolean;
		lastReadAt: number;
		/** When the tab went hidden, until the read that follows has recorded what was already open. */
		baselineAt: number | null;
		hiddenPeriod: boolean;
		retryUsed: boolean;
		retryTimer: ReturnType<typeof setTimeout> | undefined;
		timer: ReturnType<typeof setTimeout> | undefined;
	} = {
		inFlight: false,
		trailing: false,
		lastReadAt: 0,
		baselineAt: null,
		hiddenPeriod: false,
		retryUsed: false,
		retryTimer: undefined,
		timer: undefined,
	};

	function remember(session: Session) {
		known.delete(session.sessionId);
		known.set(session.sessionId, session);
		if (known.size > KNOWN_SESSIONS_LIMIT) {
			const oldest = known.keys().next().value;
			if (oldest !== undefined) known.delete(oldest);
		}
	}

	/** The session as the list holds it, else as the live frames last showed it. */
	function lookupSession(sessionId: string): { session: Session; inStore: boolean } | undefined {
		const stored = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
		if (stored) return { session: stored, inStore: true };
		const seen = known.get(sessionId);
		return seen ? { session: seen, inStore: false } : undefined;
	}

	/** One authorized read of a session nothing else knows. */
	async function readSession(sessionId: string): Promise<Session | null> {
		try {
			const detail = await request<{ session: Session }>(
				`/sessions/${encodeURIComponent(sessionId)}`,
				undefined,
				{ background: true },
			);
			return detail.session ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * One inbox read. A baseline read only records what was open before the tab hid (with a second of clock skew
	 * leaning toward announcing); a request opened at or after that moment, even during the read, is announced.
	 * The inbox may show more than the viewer's own sessions, so in team mode the own-session policy decides.
	 */
	async function readWatcherRequests(baselineAt: number | null): Promise<boolean> {
		const inbox = await request<Inbox>("/ai/inbox?kinds=hitl&limit=20", undefined, {
			background: true,
		}).catch(() => null);
		if (!inbox) return false;
		const items = inbox.items.filter((item) => item.kind === "hitl");
		const fresh = new Set(blocked.unseenWatcherIds(items.map((item) => item.id)));
		if (!document.hidden) return true;
		const cutoff = baselineAt === null ? null : baselineAt - BASELINE_SKEW_MS;
		for (const item of items) {
			if (!fresh.has(item.id)) continue;
			if (cutoff !== null && !(Date.parse(item.openedAt) >= cutoff)) continue;
			const ctx = context();
			let found = lookupSession(item.sessionId);
			if (!found && ctx.teamMode) {
				const read = await readSession(item.sessionId);
				if (read) {
					remember(read);
					found = { session: read, inStore: false };
				}
			}
			const inScope = ctx.teamMode
				? found !== undefined && plan(found.session, found.inStore, ctx).notify
				: true;
			const note = blockedNotification(
				"watcher",
				{ sessionId: item.sessionId, displayName: item.sessionName, cwd: found?.session.cwd },
				{ hidden: document.hidden, inScope },
			);
			if (note) sendNotification(note.title, note.body);
		}
		return true;
	}

	/**
	 * Asks for an inbox read, at most one in flight plus one trailing, and no more than one per
	 * `INBOX_READ_MIN_GAP_MS`. Nothing is read unless the tab is hidden and notifications are allowed.
	 */
	function requestInboxRead() {
		if (!document.hidden || !notificationsGranted()) return;
		if (gate.inFlight) {
			gate.trailing = true;
			return;
		}
		const wait = gate.lastReadAt + inboxReadGapMs - Date.now();
		if (wait > 0) {
			if (!gate.timer) {
				gate.timer = setTimeout(() => {
					gate.timer = undefined;
					requestInboxRead();
				}, wait);
			}
			return;
		}
		gate.inFlight = true;
		gate.lastReadAt = Date.now();
		const baselineAt = gate.baselineAt;
		gate.baselineAt = null;
		void readWatcherRequests(baselineAt).then((ok) => {
			gate.inFlight = false;
			if (ok) {
				gate.retryUsed = false;
			} else {
				// A failed baseline keeps the hide time, so the read that finally works still applies the cutoff.
				if (baselineAt !== null && gate.baselineAt === null) gate.baselineAt = baselineAt;
				// One bounded retry, then wait for the next change or visibility event.
				if (!gate.retryUsed) {
					gate.retryUsed = true;
					gate.retryTimer = setTimeout(() => {
						gate.retryTimer = undefined;
						requestInboxRead();
					}, inboxRetryMs);
				}
			}
			if (gate.trailing) {
				gate.trailing = false;
				requestInboxRead();
			}
		});
	}

	return {
		/** The tab hid, came back, or the socket (re)opened. */
		visibilityChanged() {
			if (!document.hidden) {
				gate.hiddenPeriod = false;
				return;
			}
			// A socket reopening while the tab stays hidden keeps the hide time and the seen set: it only catches up.
			if (!gate.hiddenPeriod) {
				gate.hiddenPeriod = true;
				gate.baselineAt = Date.now();
			}
			requestInboxRead();
		},

		sessionCreated(session: Session, notify: boolean) {
			remember(session);
			// Off until this browser opts in: starting a session is not a moment that needs the person.
			if (notify && notifyNewSession()) {
				sendNotification(
					"New session",
					`${session.displayName || "Session"} started in ${session.cwd?.split("/").pop() || "unknown"}`,
				);
			}
		},

		sessionUpdated(session: Session, notify: boolean) {
			// With "Notify on every turn" on: each working-to-idle change says "stopped" (it can't tell how the
			// turn ended). Otherwise the settled frame is the one notification.
			const note = hiddenTabNotification(
				{ type: "session_updated", session },
				{ hidden: document.hidden, inScope: notify, wasWorking: working.get(session.sessionId) },
				notifyEveryTurn(),
			);
			if (note) sendNotification(note.title, note.body);
			// A wait that opened on this update: tracked for every update, announced only to a hidden tab.
			if (blocked.permissionOpened(session)) {
				const alert = blockedNotification("permission", session, {
					hidden: document.hidden,
					inScope: notify,
				});
				if (alert) sendNotification(alert.title, alert.body);
			}
			working.set(session.sessionId, session.isWorking);
			remember(session);
		},

		/**
		 * "Your turn" for a hidden tab. The list may leave the session out, so the live frames are asked, and then
		 * (team mode) one authorized read of the session; a failed read says nothing. Solo has no owner to judge.
		 */
		async turnSettled(sessionId: string) {
			if (!document.hidden) return;
			const ctx = context();
			let found = lookupSession(sessionId);
			if (!found && ctx.teamMode) {
				const read = await readSession(sessionId);
				if (!read) return;
				remember(read);
				found = { session: read, inStore: false };
			}
			const note = hiddenTabNotification(
				{ type: "turn_settled" },
				{
					hidden: document.hidden,
					inScope: found ? plan(found.session, found.inStore, context()).notify : true,
					stored: found?.session ?? { sessionId },
				},
				notifyEveryTurn(),
			);
			if (note) sendNotification(note.title, note.body);
		},

		inboxChanged: requestInboxRead,

		dispose() {
			clearTimeout(gate.timer);
			clearTimeout(gate.retryTimer);
			gate.timer = undefined;
			gate.retryTimer = undefined;
		},
	};
}

export type HiddenTabAlerts = ReturnType<typeof createHiddenTabAlerts>;
