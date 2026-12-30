import { useCallback, useEffect, useRef } from "react";
import type { Inbox, Session } from "../../shared/types.js";
import { request } from "../lib/api.js";
import { BROWSER_WS_PATH } from "../lib/paths.js";
import {
	blockedNotification,
	createBlockedTracker,
	hiddenTabNotification,
	notifyEveryTurn,
	notifyNewSession,
} from "../lib/turn-stopped-notification.js";
import { useConnectionStore } from "../stores/connection-store.js";
import { useDashboardScopeStore } from "../stores/dashboard-scope-store.js";
import { useEventStore } from "../stores/event-store.js";
import { useInboxSignalStore } from "../stores/inbox-signal-store.js";
import { useReachabilityStore } from "../stores/reachability-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUserStore } from "../stores/user-store.js";
import { currentOwnershipUi } from "./useOwnershipUi.js";
import {
	type SocketContext,
	planSessionMessage,
	shouldAcceptLiveEvent,
} from "./ws-owner-filter.js";

function sendNotification(title: string, body?: string) {
	if (!("Notification" in window)) return;
	if (Notification.permission === "granted") {
		new Notification(title, { body, icon: "/assets/agentpulse-social.jpg" });
	}
}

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

/** What the dashboard is showing and who is looking, read at the moment a message arrives. */
function socketContext(): SocketContext {
	return {
		owner: useDashboardScopeStore.getState().owner,
		host: useDashboardScopeStore.getState().host,
		viewerUserId: useUserStore.getState().userId,
		teamMode: currentOwnershipUi().showTeamCopy,
		watchedSessionId: useEventStore.getState().watchedSessionId,
	};
}

export function useNotificationPermission() {
	useEffect(() => {
		if ("Notification" in window && Notification.permission === "default") {
			Notification.requestPermission();
		}
	}, []);
}

/** How often a paused socket tries one upgrade. Polling carries the page meanwhile, so this can be slow. */
export const PAUSED_RETRY_MS = 120_000;

/**
 * Live updates over the dashboard socket. Pass `enabled: false` until the
 * viewer may use the app: a signed-out or must-change-password viewer is
 * refused at the upgrade, and retrying would only burn the failure budget.
 */
export function useWebSocket(enabled = true) {
	const wsRef = useRef<WebSocket | null>(null);
	const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	// A-M6: use the shared applySessionUpdate reducer so WS and polling
	// paths share identical add-or-update semantics.
	const applySessionUpdate = useSessionStore((s) => s.applySessionUpdate);
	const addLiveEvent = useEventStore((s) => s.addLiveEvent);
	const markConnected = useConnectionStore((s) => s.markConnected);
	const setWsState = useConnectionStore((s) => s.setWsState);

	// Track previous isWorking state to detect transitions
	const workingRef = useRef<Map<string, boolean>>(new Map());
	// The latest frame of each session, kept apart from the filtered list: a session the view leaves out
	// (another machine, another owner's tab) can still be the viewer's own and still need them.
	const knownRef = useRef<Map<string, Session>>(new Map());
	const blockedRef = useRef(createBlockedTracker());
	const inboxReadRef = useRef<{
		inFlight: boolean;
		trailing: boolean;
		lastReadAt: number;
		/** When the tab went hidden, until the read that follows has recorded what was already open. */
		baselineAt: number | null;
		hiddenPeriod: boolean;
		retryUsed: boolean;
		retryTimer: ReturnType<typeof setTimeout> | undefined;
		timer: ReturnType<typeof setTimeout> | undefined;
	}>({
		inFlight: false,
		trailing: false,
		lastReadAt: 0,
		baselineAt: null,
		hiddenPeriod: false,
		retryUsed: false,
		retryTimer: undefined,
		timer: undefined,
	});
	// Count of consecutive WS failures with no successful open between
	// them. After a few in a row we assume the SSO session expired and
	// ask the app to reload (top-level nav completes the reauth dance).
	const consecutiveFailuresRef = useRef(0);
	const FAILURE_RELOAD_THRESHOLD = 3;
	// A paused socket's own slow attempt is under way: it stays "paused" unless it opens.
	const pausedAttemptRef = useRef(false);

	const remember = useCallback((session: Session) => {
		const known = knownRef.current;
		known.delete(session.sessionId);
		known.set(session.sessionId, session);
		if (known.size > KNOWN_SESSIONS_LIMIT) {
			const oldest = known.keys().next().value;
			if (oldest !== undefined) known.delete(oldest);
		}
	}, []);

	/** The session as the list holds it, else as the live frames last showed it. */
	const lookupSession = useCallback(
		(sessionId: string): { session: Session; inStore: boolean } | undefined => {
			const stored = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
			if (stored) return { session: stored, inStore: true };
			const known = knownRef.current.get(sessionId);
			return known ? { session: known, inStore: false } : undefined;
		},
		[],
	);

	/** A settled turn for a session neither the list nor the frames know: one authorized read of it. */
	const readSession = useCallback(async (sessionId: string): Promise<Session | null> => {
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
	}, []);

	/**
	 * One inbox read: every watcher request the server returns is already authorized for this viewer, so each
	 * one never seen before is announced from its own fields (it need not be in the list or the frame cache).
	 * A baseline read only records the ids, so a request that opened while the tab was visible isn't announced
	 * when the tab hides.
	 */
	const readWatcherRequests = useCallback(
		async (baselineAt: number | null): Promise<boolean> => {
			const inbox = await request<Inbox>("/ai/inbox?kinds=hitl&limit=20", undefined, {
				background: true,
			}).catch(() => null);
			if (!inbox) return false;
			const items = inbox.items.filter((item) => item.kind === "hitl");
			const fresh = new Set(blockedRef.current.unseenWatcherIds(items.map((item) => item.id)));
			if (!document.hidden) return true;
			// A baseline read only records what was open before the tab hid (with a second of clock skew leaning
			// toward announcing); a request opened at or after that moment, even during this read, is announced.
			const cutoff = baselineAt === null ? null : baselineAt - BASELINE_SKEW_MS;
			for (const item of items) {
				if (!fresh.has(item.id)) continue;
				if (cutoff !== null && !(Date.parse(item.openedAt) >= cutoff)) continue;
				// The inbox may show more than the viewer's own sessions (an admin reads everyone's): the same
				// own-session policy as every other alert decides. A session nothing knows is read once; a
				// failed read says nothing.
				const ctx = socketContext();
				let found = lookupSession(item.sessionId);
				if (!found && ctx.teamMode) {
					const read = await readSession(item.sessionId);
					if (read) {
						remember(read);
						found = { session: read, inStore: false };
					}
				}
				const inScope = ctx.teamMode
					? found !== undefined && planSessionMessage(found.session, found.inStore, ctx).notify
					: true;
				const note = blockedNotification(
					"watcher",
					{
						sessionId: item.sessionId,
						displayName: item.sessionName,
						cwd: found?.session.cwd,
					},
					{ hidden: document.hidden, inScope },
				);
				if (note) sendNotification(note.title, note.body);
			}
			return true;
		},
		[lookupSession, readSession, remember],
	);

	/**
	 * Asks for an inbox read, at most one in flight plus one trailing, and no more than one per
	 * `INBOX_READ_MIN_GAP_MS`. Nothing is read unless the tab is hidden and notifications are allowed.
	 */
	const requestInboxRead = useCallback(() => {
		if (!document.hidden || !notificationsGranted()) return;
		const gate = inboxReadRef.current;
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
	}, [readWatcherRequests]);

	/** The tab went hidden (or loaded hidden): the next read records what is already open instead of announcing it. */
	const baselineWatcherRequests = useCallback(() => {
		const gate = inboxReadRef.current;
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
	}, [requestInboxRead]);

	/**
	 * "Your turn" for a hidden tab. The list may leave the session out, so the live frames are asked, and then
	 * (team mode) one authorized read of the session; a failed read says nothing. Solo has no owner to judge.
	 */
	const announceSettledTurn = useCallback(
		async (sessionId: string) => {
			if (!document.hidden) return;
			const ctx = socketContext();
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
					inScope: found
						? planSessionMessage(found.session, found.inStore, socketContext()).notify
						: true,
					stored: found?.session ?? { sessionId },
				},
				notifyEveryTurn(),
			);
			if (note) sendNotification(note.title, note.body);
		},
		[lookupSession, readSession, remember],
	);

	const connect = useCallback(() => {
		const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
		const host = window.location.host;
		const url = `${protocol}//${host}${BROWSER_WS_PATH}`;

		const ws = new WebSocket(url);
		wsRef.current = ws;

		ws.onopen = () => {
			console.log("[ws] Connected");
			consecutiveFailuresRef.current = 0;
			pausedAttemptRef.current = false;
			// A reconnect (not the first connection) may follow a role or mode change made elsewhere.
			const isReconnect = useConnectionStore.getState().lastConnectedAt !== null;
			markConnected();
			if (isReconnect) useUserStore.getState().recheck();
			ws.send(JSON.stringify({ type: "subscribe", channels: ["sessions"] }));
			baselineWatcherRequests();
		};

		ws.onmessage = (event) => {
			try {
				const msg = JSON.parse(event.data);

				switch (msg.type) {
					case "session_created": {
						const newSession = msg.data.session;
						// The store keeps out a row the view doesn't show; the plan says
						// whether it may also raise a notification (the viewer's own sessions
						// in team mode, everything in solo).
						const plan = planSessionMessage(newSession, false, socketContext());
						remember(newSession);
						applySessionUpdate(newSession);
						// Off until this browser opts in: starting a session is not a moment that needs the person.
						if (plan.notify && notifyNewSession()) {
							sendNotification(
								"New session",
								`${newSession.displayName || "Session"} started in ${newSession.cwd?.split("/").pop() || "unknown"}`,
							);
						}
						break;
					}
					case "session_updated": {
						const session = msg.data.session;
						const wasWorking = workingRef.current.get(session.sessionId);

						const wasInStore = useSessionStore
							.getState()
							.sessions.some((existing) => existing.sessionId === session.sessionId);
						const plan = planSessionMessage(session, wasInStore, socketContext());

						// With "Notify on every turn" on: each working-to-idle change says "stopped" (it can't tell how
						// the turn ended). Otherwise the settled frame below is the one notification.
						const note = hiddenTabNotification(
							{ type: "session_updated", session },
							{ hidden: document.hidden, inScope: plan.notify, wasWorking },
							notifyEveryTurn(),
						);
						if (note) sendNotification(note.title, note.body);

						// A wait that opened on this update: tracked for every update, announced only to a hidden tab.
						if (blockedRef.current.permissionOpened(session)) {
							const blocked = blockedNotification("permission", session, {
								hidden: document.hidden,
								inScope: plan.notify,
							});
							if (blocked) sendNotification(blocked.title, blocked.body);
						}

						workingRef.current.set(session.sessionId, session.isWorking);
						remember(session);
						applySessionUpdate(session);
						break;
					}
					case "session_ended":
						applySessionUpdate(msg.data.session);
						break;
					case "new_event":
						// Only a session id comes with it: ask the store who owns that session.
						if (
							shouldAcceptLiveEvent(
								msg.data.sessionId,
								useSessionStore.getState().sessions,
								socketContext(),
							)
						) {
							addLiveEvent(msg.data);
						}
						break;
					case "turn_settled":
						void announceSettledTurn(msg.data.sessionId);
						break;
					case "inbox_changed":
						useInboxSignalStore.getState().bump();
						requestInboxRead();
						break;
					case "heartbeat":
						break;
				}
			} catch {
				// Ignore parse errors
			}
		};

		ws.onclose = () => {
			pausedAttemptRef.current = false;
			consecutiveFailuresRef.current += 1;
			if (consecutiveFailuresRef.current >= FAILURE_RELOAD_THRESHOLD) {
				// Give up on WS; polling is the fallback update path.
				// Do NOT reload here — the paused state is the user's signal that
				// live updates have degraded. If auth is genuinely expired, the
				// polling path will surface that via its own error handling.
				setWsState("paused");
				// An upgrade can fail while HTTP stays healthy, so no recovery would ever restart this socket.
				// One quiet attempt at a time; a failure lands back here. A hidden tab, or an outage the
				// recovery below will end, skips its turn.
				const tryAgainLater = () => {
					reconnectTimeoutRef.current = setTimeout(() => {
						if (document.hidden || useReachabilityStore.getState().unreachable) {
							tryAgainLater();
							return;
						}
						pausedAttemptRef.current = true;
						connect();
					}, PAUSED_RETRY_MS);
				};
				tryAgainLater();
				return;
			}
			setWsState("reconnecting");
			console.log(
				`[ws] Disconnected (attempt ${consecutiveFailuresRef.current}), reconnecting in 3s…`,
			);
			reconnectTimeoutRef.current = setTimeout(connect, 3000);
		};

		ws.onerror = () => {
			ws.close();
		};
	}, [
		applySessionUpdate,
		addLiveEvent,
		markConnected,
		setWsState,
		remember,
		announceSettledTurn,
		requestInboxRead,
		baselineWatcherRequests,
	]);

	useEffect(() => {
		if (!enabled) return;
		consecutiveFailuresRef.current = 0;
		connect();
		const onVisibility = () => baselineWatcherRequests();
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			clearTimeout(inboxReadRef.current.timer);
			clearTimeout(inboxReadRef.current.retryTimer);
			inboxReadRef.current.retryTimer = undefined;
			inboxReadRef.current.timer = undefined;
			if (wsRef.current) {
				// Closing on purpose (sign-out, a gate that closed): no reconnect.
				wsRef.current.onclose = null;
				wsRef.current.close();
			}
			if (reconnectTimeoutRef.current) {
				clearTimeout(reconnectTimeoutRef.current);
			}
		};
	}, [connect, enabled, baselineWatcherRequests]);

	// After an outage the socket has usually given up ("paused" after three failures, about nine seconds in),
	// and nothing reloads the page now to bring it back. When the server is reachable again, start over. Only
	// a paused socket is restarted, so a socket that is open, or one already waiting to reconnect, is never
	// doubled; one that is still trying just gets its failure count back.
	const recoveries = useReachabilityStore((s) => s.recoveries);
	const seenRecoveries = useRef(recoveries);
	useEffect(() => {
		if (recoveries === seenRecoveries.current) return;
		seenRecoveries.current = recoveries;
		if (!enabled) return;
		// Whatever the socket is doing, a recovery buys one fresh budget of failures: an attempt already
		// pending (the third, say) would otherwise fail into "paused" with nothing left to fire again.
		consecutiveFailuresRef.current = 0;
		if (useConnectionStore.getState().wsState !== "paused") return;
		// Its slow attempt is already the one socket; with the budget back, a failure retries in 3 s.
		if (pausedAttemptRef.current) return;
		clearTimeout(reconnectTimeoutRef.current);
		setWsState("reconnecting");
		connect();
	}, [recoveries, enabled, connect, setWsState]);

	return wsRef;
}
