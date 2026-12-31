import { EventEmitter } from "node:events";
import type { Session, SessionEvent, WsMessageType } from "../../shared/types.js";
import {
	type InboxChangeSubject,
	broadcast,
	broadcastInboxChanged,
	broadcastTurnSettled,
} from "../ws/handler.js";
import type { Boundary } from "./ai/turn-identity.js";
import { mapSessionDto } from "./session-dto.js";

// A raw sessions row (or a row-shaped object with the extra fields a
// caller has already merged in, e.g. managedSession) — or an already-mapped
// Session. Every caller passes this; mapSessionDto (D14/F48) computes
// nameSource/nativeName here, at the single choke point every WebSocket
// session broadcast passes through, so no caller can forget it. Declared as
// a generic constraint (rather than `& Record<string, unknown>`) so both a
// bare object literal with extra fields (tests) and the `Session` interface
// (which has no index signature) satisfy it.
type SessionLike = { displayName: string | null; metadata: unknown };

// In-process event bus. Backend services (the AI watcher runner, future
// metrics collectors, etc.) subscribe here instead of polling. Kept
// separate from the websocket broadcast channel so client-connection
// counts / filtering don't affect backend consumers.
//
// A-M3: sessionBus is the single source of truth for session state changes.
// WS broadcast is a subscriber on this bus (wired in ws/handler.ts via
// initWsBroadcaster). notifySession* functions only emit to sessionBus;
// they do NOT call broadcast() directly. The exception is notifyChannel()
// which forwards typed channel messages — it has no session-state semantics
// and is not bus-routed.
/**
 * `late` marks a report a supervisor delivered from its offline queue rather
 * than as it happened (decided only by the authenticated sender's replay
 * header). Listeners that react to "something just happened" (the watcher, the
 * inline embedder, Live Activity) skip it; the WS broadcast does not.
 */
export interface SessionUpdateMeta {
	late?: true;
}

type SessionBusEvents = {
	session_created: [Session];
	session_updated: [Session, SessionUpdateMeta?];
	session_event: [{ sessionId: string; event: SessionEvent; late?: true }];
	// A turn boundary (a turn ended, the session ended, a turn began) in a session
	// someone is watching. Emitted by ingest for hook events, so the watcher hears
	// about them without every hook event being broadcast on `session_event`.
	watcher_wake: [{ sessionId: string; event: SessionEvent; boundary: Boundary }];
};

class SessionBus extends EventEmitter<SessionBusEvents> {}
export const sessionBus = new SessionBus();
sessionBus.setMaxListeners(50);

// Export the type so ws/handler can reference it structurally without
// importing the concrete class (avoids the circular dep).
export type { SessionBus };

export function notifyChannel(type: WsMessageType, data: unknown, channel = "sessions") {
	// Direct broadcast: channel-routed messages don't go through sessionBus
	// because they carry arbitrary WsMessageType payloads, not session state.
	broadcast(type, data, channel);
}

const pendingInboxBroadcasts = new Set<Promise<void>>();

/**
 * The inbox changed (an item opened, was answered, or was snoozed). Fire-and-forget: a
 * failure to tell sockets never fails the change that caused it.
 */
export function notifyInboxChanged(subject: InboxChangeSubject): void {
	const sent: Promise<void> = broadcastInboxChanged(subject)
		.catch((err) => {
			console.error(
				"[ws] inbox_changed broadcast failed",
				err instanceof Error ? err.name : "unknown",
			);
		})
		.finally(() => pendingInboxBroadcasts.delete(sent));
	pendingInboxBroadcasts.add(sent);
}

/**
 * A session's turn settled: tell the web dashboards allowed to see it. Fire-and-forget, like `notifyInboxChanged`.
 * The settle module calls it through its listener (wired in `index.ts`), whether or not push is configured.
 */
export function notifyTurnSettled(sessionId: string): void {
	const sent: Promise<void> = broadcastTurnSettled(sessionId)
		.catch((err) => {
			console.error(
				"[ws] turn_settled broadcast failed",
				err instanceof Error ? err.name : "unknown",
			);
		})
		.finally(() => pendingInboxBroadcasts.delete(sent));
	pendingInboxBroadcasts.add(sent);
}

/** Test seam: resolves when every inbox_changed broadcast started so far has reached its sockets. */
export async function awaitInboxBroadcastsForTest(): Promise<void> {
	while (pendingInboxBroadcasts.size > 0) await Promise.all([...pendingInboxBroadcasts]);
}

export function notifySessionCreated<T extends SessionLike>(session: T) {
	// Bus-only. initWsBroadcaster (ws/handler.ts) broadcasts "session_created"
	// when it receives this event. No direct broadcast() call here.
	sessionBus.emit("session_created", mapSessionDto(session) as unknown as Session);
}

export function notifySessionUpdated<T extends SessionLike>(session: T, opts?: { late?: boolean }) {
	// Bus-only. initWsBroadcaster broadcasts "session_updated".
	const mapped = mapSessionDto(session) as unknown as Session;
	if (opts?.late) sessionBus.emit("session_updated", mapped, { late: true });
	else sessionBus.emit("session_updated", mapped);
}

export function notifySessionEvents(
	sessionId: string,
	events: SessionEvent[],
	opts?: { late?: boolean },
) {
	for (const event of events) {
		// Bus-only. initWsBroadcaster handles the broadcastToSession call.
		sessionBus.emit(
			"session_event",
			opts?.late ? { sessionId, event, late: true } : { sessionId, event },
		);
	}
}

export function notifyWatcherWake(sessionId: string, event: SessionEvent, boundary: Boundary) {
	sessionBus.emit("watcher_wake", { sessionId, event, boundary });
}
