import type { ServerWebSocket } from "bun";
import { eq, inArray } from "drizzle-orm";
import { WS_HEARTBEAT_INTERVAL_MS } from "../../shared/constants.js";
import type { Session, SessionEvent, WsMessage, WsMessageType } from "../../shared/types.js";
import type { Actor } from "../auth/actor.js";
import { SCOPE_ALL, getApiKeyLiveStates, getInactiveApiKeyIds } from "../auth/api-key.js";
import type { AuthUser } from "../auth/middleware.js";
import { resolveEffectiveRole, scopesIncludeManage } from "../auth/route-scope-policy.js";
import { getDb } from "../db/client.js";
import { sessions, users } from "../db/schema/index.js";
import { canReadSession } from "../services/authorization.js";
import { COMPACT_FIELD_MAX_BYTES, compactEvent } from "../services/event-compact.js";
import { type InstanceMode, getMode } from "../services/instance-mode.js";
import { getUserGateStates } from "../services/user-identity.js";
import { setWsRevalidationListener } from "./revalidation.js";
import type { WsConnectionData, WsProfile } from "./ws-auth.js";

/**
 * Close codes the server sends. A client treats them differently:
 *  - 4001: the credential is no longer valid (key revoked or deleted, user
 *    disabled, password change required). Reconnecting won't help; re-pair or sign in.
 *  - 4003: the credential is still valid but the authority behind it changed (the
 *    instance mode switched, or the key was handed to another owner). Reconnect
 *    and the socket is judged afresh.
 *  - 1011: the server couldn't decide (a database error while resolving
 *    authority); the socket is closed rather than left unjudged. Reconnect.
 */
export const WS_CLOSE_AUTH_REVOKED = 4001;
export const WS_CLOSE_AUTHORITY_CHANGED = 4003;
const WS_CLOSE_UNAVAILABLE = 1011;

/** Largest inbound frame the server accepts (a subscribe is a few hundred bytes). */
export const WS_MAX_INBOUND_BYTES = 16 * 1024;
/** Most channels one subscribe/unsubscribe message may name, and one socket may hold. */
export const WS_MAX_CHANNELS_PER_MESSAGE = 50;
export const WS_MAX_CHANNELS_PER_SOCKET = 200;
const WS_MAX_CHANNEL_NAME_LENGTH = 256;
/** Most sockets one API key may hold open at once (refused at the upgrade with 429). */
export const WS_MAX_SOCKETS_PER_KEY = 8;
/** Most session ids one sweep query names; a longer list is read in several queries. */
export const WS_SWEEP_QUERY_CHUNK = 500;
/** A rejected-subscribe frame is sent at most this often per socket, so rejecting can't be a flood of its own. */
const WS_REJECT_FRAME_MIN_INTERVAL_MS = 1000;
/** Subscribe/unsubscribe messages per socket: a burst, then a steady rate. */
const WS_MESSAGE_BURST = 20;
const WS_MESSAGES_PER_SECOND = 2;

interface WsClient {
	ws: ServerWebSocket<unknown>;
	channels: Set<string>;
	/** The user the connection is acting as: the cookie/SSO user, or an API key's owner. Null for DISABLE_AUTH, a service key, a supervisor credential. */
	userId: string | null;
	/** The API key the connection authenticated with, null when it didn't use one. */
	keyId: string | null;
	profile: WsProfile;
	/** The key's scopes (a human, or auth off, carries the wildcard). */
	scopes: readonly string[];
	/**
	 * What decides whether this socket may be told that a session has an open watcher request. A
	 * restricted socket uses `reader`; every other socket (a manage key, a dashboard user) is resolved
	 * into this, best effort: null means unresolved, and an unresolved socket is told nothing.
	 */
	watcherReader: RestrictedReader | null;
	/** Ticket of the newest authority refresh (`reader` or `watcherReader`) to start; an older one that finishes late is discarded. */
	refreshSeq: number;
	/**
	 * True for a key without manage: it may subscribe only to `sessions` and to
	 * `session:<id>` channels it can read, never `*`, and in team mode sees only
	 * the sessions `canReadSession` allows. Everyone else keeps the unfiltered feed.
	 */
	restricted: boolean;
	/** A restricted socket's current authority; null until resolved (nothing is delivered meanwhile). */
	reader: RestrictedReader | null;
	/** The instance mode the socket was first judged under. Kept apart from `reader`, which a failed refresh clears, so a mode change is never missed. */
	connectedMode: InstanceMode | null;
	/** Bumped by every restricted sweep, so a subscribe judged against older state can tell and look again. */
	epoch: number;
	/** Token bucket for control messages. */
	tokens: number;
	tokensAt: number;
	rejectedAt: number;
}

interface RestrictedReader {
	actor: Actor;
	mode: InstanceMode;
}

/** Per-field budget on a mobile socket's event payload. */
const MOBILE_FIELD_MAX_BYTES = COMPACT_FIELD_MAX_BYTES;
const SESSION_CHANNEL_PREFIX = "session:";

const clients = new Map<ServerWebSocket<unknown>, WsClient>();

// Handle new WebSocket connection. The identity was resolved at upgrade
// time (guardWsUpgrade) and rides on `ws.data`; a socket opened without it
// (none in production) is treated as having no user, no key and full read access.
// A restricted socket's authority is resolved before this settles; until then
// nothing is delivered to it.
export async function handleWsOpen(ws: ServerWebSocket<unknown>): Promise<void> {
	const data = ws.data as Partial<WsConnectionData> | undefined;
	const scopes = data?.scopes ?? [SCOPE_ALL];
	const client: WsClient = {
		ws,
		channels: new Set(["sessions"]),
		userId: data?.userId ?? null,
		keyId: data?.keyId ?? null,
		profile: data?.profile ?? "web",
		scopes,
		watcherReader: null,
		refreshSeq: 0,
		restricted: !scopesIncludeManage(scopes),
		reader: null,
		connectedMode: null,
		epoch: 0,
		tokens: WS_MESSAGE_BURST,
		tokensAt: Date.now(),
		rejectedAt: 0,
	};
	clients.set(ws, client);
	console.log(`[ws] Client connected (${clients.size} total)`);
	if (!client.restricted) {
		await refreshWatcherReaders([client]);
		return;
	}
	try {
		await refreshRestrictedReaders([client]);
	} catch (err) {
		logSweepFailure("ws_open_authorization_failed", err);
		closeClient(client, "authorization_unavailable", WS_CLOSE_UNAVAILABLE);
	}
}

function takeToken(client: WsClient): boolean {
	const now = Date.now();
	client.tokens = Math.min(
		WS_MESSAGE_BURST,
		client.tokens + ((now - client.tokensAt) / 1000) * WS_MESSAGES_PER_SECOND,
	);
	client.tokensAt = now;
	if (client.tokens < 1) return false;
	client.tokens -= 1;
	return true;
}

/** How many sockets this key holds open right now (for the per-key cap at upgrade). */
export function openSocketCountForKey(keyId: string): number {
	let count = 0;
	for (const client of clients.values()) if (client.keyId === keyId) count++;
	return count;
}

/**
 * Tells a client its subscribe was not applied, so it isn't left believing it is
 * subscribed. One small frame, at most once a second per socket. Clients ignore
 * message types they don't know.
 */
function rejectSubscribe(
	client: WsClient,
	reason: "rate_limited" | "invalid_channels" | "too_many_channels" | "channel_limit",
): void {
	const now = Date.now();
	if (now - client.rejectedAt < WS_REJECT_FRAME_MIN_INTERVAL_MS) return;
	client.rejectedAt = now;
	try {
		client.ws.send(JSON.stringify({ type: "subscribe_rejected", reason }));
	} catch {
		// Client disconnected, will be cleaned up on close
	}
}

/** The channel names in a message, or null when the message is malformed or too big. */
function channelsOf(msg: WsMessage): string[] | null {
	if (!Array.isArray(msg.channels) || msg.channels.length > WS_MAX_CHANNELS_PER_MESSAGE)
		return null;
	return msg.channels.filter(
		(channel): channel is string =>
			typeof channel === "string" && channel.length <= WS_MAX_CHANNEL_NAME_LENGTH,
	);
}

function addChannel(client: WsClient, channel: string): void {
	if (client.channels.has(channel)) return;
	if (client.channels.size < WS_MAX_CHANNELS_PER_SOCKET) client.channels.add(channel);
	else rejectSubscribe(client, "channel_limit");
}

/**
 * Handle an incoming message. A full-access socket's subscribe is applied before
 * this returns; a restricted socket's `session:<id>` subscribe waits on one
 * read of the session, so the returned promise settles when it has been judged.
 * An unauthorized subscribe is dropped without a reply.
 */
export async function handleWsMessage(
	ws: ServerWebSocket<unknown>,
	message: string | Buffer,
): Promise<void> {
	try {
		const msg = JSON.parse(typeof message === "string" ? message : message.toString()) as WsMessage;

		const client = clients.get(ws);
		if (!client) return;
		if (msg.type !== "subscribe" && msg.type !== "unsubscribe") return;
		const subscribing = msg.type === "subscribe";
		if (!takeToken(client)) {
			if (subscribing) rejectSubscribe(client, "rate_limited");
			return;
		}
		const channels = channelsOf(msg);
		if (!channels) {
			if (subscribing) {
				rejectSubscribe(
					client,
					Array.isArray(msg.channels) ? "too_many_channels" : "invalid_channels",
				);
			}
			return;
		}

		if (msg.type === "unsubscribe") {
			for (const channel of channels) client.channels.delete(channel);
			return;
		}

		const pending: string[] = [];
		for (const channel of channels) {
			if (!client.restricted) addChannel(client, channel);
			else if (channel === "sessions") addChannel(client, channel);
			else if (isSessionChannel(channel)) pending.push(channel);
			// anything else, `*` included, is manage-only and dropped
		}
		if (pending.length > 0) await subscribeReadable(client, pending);
	} catch {
		// Ignore malformed messages
	}
}

function isSessionChannel(channel: unknown): channel is string {
	return (
		typeof channel === "string" &&
		channel.startsWith(SESSION_CHANNEL_PREFIX) &&
		channel.length > SESSION_CHANNEL_PREFIX.length
	);
}

/**
 * Adds the channels this restricted socket can read right now. The decision is
 * made against state read after the socket's epoch was noted; if a sweep ran in
 * between, the state may be older than the change that prompted it, so the
 * subscribe looks again (and is dropped if it can't settle).
 */
async function subscribeReadable(client: WsClient, channels: string[]): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt++) {
		// Always fresh: a key revoked since the socket opened ends it here.
		try {
			await refreshRestrictedReaders([client]);
		} catch (err) {
			logSweepFailure("ws_subscribe_authorization_failed", err);
			closeClient(client, "authorization_unavailable", WS_CLOSE_UNAVAILABLE);
			return;
		}
		if (!clients.has(client.ws)) return;
		const epoch = client.epoch;
		const owners = await sessionOwners(channels.map(sessionIdOf));
		const reader = client.reader;
		if (!reader || !clients.has(client.ws)) return;
		if (client.epoch !== epoch) continue;
		for (const channel of channels) {
			const row = owners.get(sessionIdOf(channel));
			if (row && canReadSession(reader.actor, row)) addChannel(client, channel);
		}
		return;
	}
}

function sessionIdOf(channel: string): string {
	return channel.slice(SESSION_CHANNEL_PREFIX.length);
}

async function sessionOwners(
	sessionIds: readonly string[],
): Promise<Map<string, { ownerUserId: string | null }>> {
	const owners = new Map<string, { ownerUserId: string | null }>();
	const unique = [...new Set(sessionIds)];
	for (let start = 0; start < unique.length; start += WS_SWEEP_QUERY_CHUNK) {
		const chunk = unique.slice(start, start + WS_SWEEP_QUERY_CHUNK);
		const rows = await getDb()
			.select({ sessionId: sessions.sessionId, ownerUserId: sessions.ownerUserId })
			.from(sessions)
			.where(
				chunk.length === 1
					? eq(sessions.sessionId, chunk[0] as string)
					: inArray(sessions.sessionId, chunk),
			);
		for (const row of rows) owners.set(row.sessionId, { ownerUserId: row.ownerUserId });
	}
	return owners;
}

// Handle WebSocket close
export function handleWsClose(ws: ServerWebSocket<unknown>) {
	clients.delete(ws);
	console.log(`[ws] Client disconnected (${clients.size} total)`);
}

// Broadcast a message to all connected clients subscribed to relevant channels.
// A web-profile socket gets the message as is. A mobile-profile socket gets a
// trimmed copy (serialized once per event) and never a `new_event` on the
// `sessions` channel; a restricted socket additionally sees only sessions its
// reader may read.
export function broadcast(type: WsMessageType, data: unknown, channel = "sessions") {
	const encoded = new Map<string, string>();
	const watcherFrame = carriesWatcherOpen(type, data);

	for (const client of clients.values()) {
		if (!client.channels.has(channel) && !client.channels.has("*")) continue;
		const mobile = client.profile === "mobile";
		if (mobile && type === "new_event" && channel === "sessions") continue;
		if (mobile && client.restricted && !mayReceive(client, type, data, channel)) continue;
		// `watcherOpen` is stamped once per frame; whether this socket may know it is judged per recipient.
		const stripWatcher = watcherFrame && !mayReceiveWatcherOpen(client, data);
		const variant = `${mobile ? "mobile" : "full"}:${stripWatcher ? "bare" : "whole"}`;
		let message = encoded.get(variant);
		if (message === undefined) {
			const body = stripWatcher ? withoutWatcherOpen(data) : data;
			message = JSON.stringify({ type, data: mobile ? shapeForMobile(type, body) : body });
			encoded.set(variant, message);
		}
		try {
			client.ws.send(message);
		} catch {
			// Client disconnected, will be cleaned up on close
		}
	}
}

type WatcherFrame = { session: { watcherOpen: boolean; ownerUserId?: string | null } };

/** True for a session frame that carries `watcherOpen`. */
function carriesWatcherOpen(type: WsMessageType, data: unknown): data is WatcherFrame {
	if (type !== "session_created" && type !== "session_updated") return false;
	const session = (data as { session?: { watcherOpen?: unknown } } | null)?.session;
	return session !== undefined && session !== null && session.watcherOpen !== undefined;
}

function withoutWatcherOpen(data: WatcherFrame): unknown {
	const { watcherOpen: _watcherOpen, ...session } = data.session;
	return { ...data, session };
}

/**
 * May this socket be told whether the session has an open watcher request? The inbox's rule
 * (`canReadSession`), for every kind of socket: a restricted one judges with its reader, any other
 * with the reader resolved for it. A socket with no reader yet is told nothing, never `false`.
 */
function mayReceiveWatcherOpen(client: WsClient, frame: WatcherFrame): boolean {
	const reader = client.restricted ? client.reader : client.watcherReader;
	return reader !== null && canReadSession(reader.actor, frame.session);
}

/** What an `inbox_changed` is about, so a restricted socket is told only about changes it could see. */
export type InboxChangeSubject = { sessionId: string } | { adminOnly: true };

/**
 * Tells connected clients their inbox may have changed. The message is `{at}` and nothing
 * else: no ids, no kinds; the client re-reads the inbox, which is filtered for it. A dashboard
 * socket always hears it. A restricted socket hears it in solo mode, and in team mode only when
 * the change concerns a session its reader may read (or, for an action request, when the
 * reader is an admin), so one member cannot watch another's inbox activity.
 */
export async function broadcastInboxChanged(subject: InboxChangeSubject): Promise<void> {
	const message = JSON.stringify({
		type: "inbox_changed",
		data: { at: new Date().toISOString() },
	});
	await sendToPermittedReaders(message, subject, { skipMobile: false, denyUnknownOwner: false });
}

/**
 * Tells web dashboards a session's turn has settled ("it's your turn"). The frame is `{sessionId}` and nothing
 * else, and it never reaches a phone (a phone has its own push). `broadcast()` would hand it to every web-profile
 * socket, restricted ones included, so this filters per client: a restricted socket hears it in solo mode, and in
 * team mode only when its reader may read the session; an unknown session is heard by no restricted socket.
 */
export async function broadcastTurnSettled(sessionId: string): Promise<void> {
	const message = JSON.stringify({ type: "turn_settled", data: { sessionId } });
	await sendToPermittedReaders(
		message,
		{ sessionId },
		{ skipMobile: true, denyUnknownOwner: true },
	);
}

/** Sends one serialized frame to each socket on the sessions channel that may hear a change to `subject`. */
async function sendToPermittedReaders(
	message: string,
	subject: InboxChangeSubject,
	opts: { skipMobile: boolean; denyUnknownOwner: boolean },
): Promise<void> {
	const listening = [...clients.values()].filter(
		(client) =>
			(client.channels.has("sessions") || client.channels.has("*")) &&
			!(opts.skipMobile && client.profile === "mobile"),
	);
	let owner: { ownerUserId?: string | null } | undefined;
	let ownerRead = false;
	for (const client of listening) {
		if (client.restricted) {
			if (!client.reader) continue;
			if (client.reader.mode !== "solo") {
				if ("adminOnly" in subject) {
					if (client.reader.actor.role !== "admin") continue;
				} else {
					if (!ownerRead) {
						owner = await sessionOwnerForInbox(subject.sessionId);
						ownerRead = true;
					}
					// The reader is read again after the await: a sweep may have cleared or replaced it meanwhile.
					const reader = client.reader;
					if (!reader || !clients.has(client.ws)) continue;
					if (opts.denyUnknownOwner && !owner) continue;
					if (!canReadSession(reader.actor, owner ?? {})) continue;
				}
			}
		}
		try {
			client.ws.send(message);
		} catch {
			// Client disconnected, will be cleaned up on close
		}
	}
}

/** The session's owner field as `canReadSession` wants it: absent for a session that can't be found. */
async function sessionOwnerForInbox(
	sessionId: string,
): Promise<{ ownerUserId?: string | null } | undefined> {
	const [row] = await getDb()
		.select({ ownerUserId: sessions.ownerUserId })
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	return row ? { ownerUserId: row.ownerUserId ?? null } : undefined;
}

/**
 * Restricted sockets get an explicit allow-list; any other message type is
 * denied, so a new broadcast type is private until someone decides otherwise.
 *  - session_created / session_updated / session_ended: only with an `ownerUserId`
 *    present on the row (null is "unowned", missing is "unknown" and denied) and
 *    only when the socket's reader may read that session.
 *  - new_event: only on a `session:<id>` channel the socket subscribed to (the
 *    subscription is the authorization).
 *  - stats_updated: team-wide counts, so solo only.
 */
function mayReceive(
	client: WsClient,
	type: WsMessageType,
	data: unknown,
	channel: string,
): boolean {
	const reader = client.reader;
	if (!reader) return false;
	switch (type) {
		case "session_created":
		case "session_updated":
		case "session_ended": {
			const session = (data as { session?: { ownerUserId?: string | null } } | null)?.session;
			if (!session || session.ownerUserId === undefined) return false;
			return canReadSession(reader.actor, session);
		}
		case "new_event":
			return isSessionChannel(channel);
		case "stats_updated":
			return reader.mode === "solo";
		default:
			return false;
	}
}

/** What a phone gets of an event: the compact form (see event-compact.ts). */
function shapeForMobile(type: WsMessageType, data: unknown): unknown {
	if (type !== "new_event" || data === null || typeof data !== "object") return data;
	return compactEvent(data, MOBILE_FIELD_MAX_BYTES);
}

// Broadcast to a specific session channel
export function broadcastToSession(sessionId: string, type: WsMessageType, data: unknown) {
	broadcast(type, data, `session:${sessionId}`);
	broadcast(type, data, "sessions"); // Also broadcast to the sessions list channel
}

// Send heartbeats to keep connections alive
export function startHeartbeat() {
	setInterval(() => {
		sendHeartbeats();
		void guardedHeartbeatTick();
	}, WS_HEARTBEAT_INTERVAL_MS);
}

let heartbeatTickRunning = false;

/**
 * One authorization sweep unless the previous one is still running, so a slow database can't pile
 * ticks up. Returns whether this call ran a sweep.
 */
export async function guardedHeartbeatTick(): Promise<boolean> {
	if (heartbeatTickRunning) return false;
	heartbeatTickRunning = true;
	try {
		await heartbeatTick();
		return true;
	} catch {
		return true;
	} finally {
		heartbeatTickRunning = false;
	}
}

/** One heartbeat to every open socket. Exported so a test can sum what actually goes out. */
export function sendHeartbeats(): void {
	const message = JSON.stringify({ type: "heartbeat", data: { timestamp: Date.now() } });
	for (const client of clients.values()) {
		try {
			client.ws.send(message);
		} catch {
			// Will be cleaned up on close
		}
	}
}

function closeClient(client: WsClient, reason: string, code = WS_CLOSE_AUTH_REVOKED): void {
	try {
		client.ws.close(code, reason);
	} catch {
		// Already closed/closing — nothing left to do.
	}
	clients.delete(client.ws);
}

/**
 * Close every open socket belonging to a user. Runs on disable and
 * whenever must_change_password is set. Idempotent — a user with no open
 * sockets is a no-op.
 */
export function closeSocketsForUser(userId: string): void {
	for (const client of [...clients.values()]) {
		if (client.userId === userId) closeClient(client, "account_disabled");
	}
}

/**
 * One heartbeat-interval sweep: re-checks, in two batched queries, every
 * connected user's disabled/must-change-password state and every
 * connected key's active flag, and closes any socket whose identity is now
 * gated. This is what bounds "a replica that didn't handle the disable" to
 * one heartbeat interval. Never rejects: a database error is logged and the
 * sweep is retried on the next tick (sockets stay as they were). Exported
 * separately from startHeartbeat's setInterval wrapper so a test can invoke
 * exactly one sweep instead of waiting WS_HEARTBEAT_INTERVAL_MS.
 *
 * It also re-judges every restricted (respond) socket: a revoked, deleted or
 * re-owned key, or an instance mode that changed since it connected, closes the
 * socket (4001); a `session:<id>` subscription whose session the socket can no
 * longer read is dropped. The same sweep runs at once when ownership, a role, the
 * mode or a key changes (requestWsRevalidation).
 */
export async function heartbeatTick(): Promise<void> {
	// Separate attempts: a failure in one sweep must not skip the other.
	try {
		await sweepGatedIdentities();
	} catch (err) {
		logSweepFailure("ws_heartbeat_failed", err);
	}
	try {
		await sweepRestrictedSockets();
	} catch (err) {
		logSweepFailure("ws_restricted_sweep_failed", err);
	}
	await refreshWatcherReaders([...clients.values()]);
}

function logSweepFailure(kind: string, err: unknown): void {
	console.error(
		JSON.stringify({
			kind,
			level: "error",
			error: err instanceof Error ? err.message : String(err),
		}),
	);
}

async function sweepGatedIdentities(): Promise<void> {
	const userIds = new Set<string>();
	const keyIds = new Set<string>();
	for (const client of clients.values()) {
		if (client.userId) userIds.add(client.userId);
		if (client.keyId) keyIds.add(client.keyId);
	}
	if (userIds.size === 0 && keyIds.size === 0) return;

	const [userStates, inactiveKeyIds] = await Promise.all([
		getUserGateStates([...userIds]),
		getInactiveApiKeyIds([...keyIds]),
	]);

	for (const client of [...clients.values()]) {
		if (client.keyId && inactiveKeyIds.has(client.keyId)) {
			closeClient(client, "api_key_revoked");
			continue;
		}
		const state = client.userId ? userStates.get(client.userId) : undefined;
		if (!state) continue; // no user, or a deleted one — nothing to reconcile here
		if (state.disabled) closeClient(client, "account_disabled");
		else if (state.mustChangePassword) closeClient(client, "password_change_required");
	}
}

setWsRevalidationListener(heartbeatTick);

/** How long an authority lookup may take before it counts as failed (the reader is then cleared). */
export const WS_AUTHORITY_LOOKUP_TIMEOUT_MS = 5000;
let authorityLookupTimeoutMs = WS_AUTHORITY_LOOKUP_TIMEOUT_MS;

/** Test-only: shorten the authority lookup deadline (null restores it). */
export function _setAuthorityLookupTimeoutForTest(ms: number | null): void {
	authorityLookupTimeoutMs = ms ?? WS_AUTHORITY_LOOKUP_TIMEOUT_MS;
}

/** The lookup's result, or a rejection once the deadline passes; a lookup that hangs must not hold a socket's authority. */
function withAuthorityDeadline<T>(lookup: Promise<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("authority lookup timed out")),
			authorityLookupTimeoutMs,
		);
		lookup.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

/**
 * The restricted sockets' authority from live state. A deleted or deactivated
 * key ends the socket (4001); a key handed to someone else, or an instance
 * mode that changed since the socket connected, ends it with 4003 (reconnect
 * and be judged afresh).
 *
 * The role comes from `resolveEffectiveRole`, so a respond key owned by an
 * admin resolves to admin: it can read every session in team mode, exactly as
 * that admin's other keys can. Scope narrows what a key may call, not who owns it.
 */
async function refreshRestrictedReaders(targets: WsClient[]): Promise<void> {
	const withKeys = targets.filter((client) => client.restricted);
	if (withKeys.length === 0) return;
	// Same ticket rule as the watcher readers: sweeps overlap, and only the newest one a socket was
	// part of may apply to it, so a slow older read can't restore an authority a newer one removed.
	const tickets = new Map(withKeys.map((client) => [client, ++client.refreshSeq] as const));
	const newest = (client: WsClient) => tickets.get(client) === client.refreshSeq;
	try {
		const [keyStates, mode] = await withAuthorityDeadline(
			Promise.all([
				getApiKeyLiveStates([...new Set(withKeys.flatMap((c) => (c.keyId ? [c.keyId] : [])))]),
				getMode(),
			]),
		);
		for (const client of withKeys) {
			if (!newest(client)) continue;
			const state = client.keyId ? keyStates.get(client.keyId) : undefined;
			if (!state?.isActive) {
				closeClient(client, "api_key_revoked");
				continue;
			}
			if (state.ownerUserId !== client.userId) {
				closeClient(client, "api_key_owner_changed", WS_CLOSE_AUTHORITY_CHANGED);
				continue;
			}
			if (client.connectedMode !== null && client.connectedMode !== mode) {
				closeClient(client, "instance_mode_changed", WS_CLOSE_AUTHORITY_CHANGED);
				continue;
			}
			const identity: AuthUser = {
				source: "api_key",
				name: "ws",
				userId: client.userId,
				keyId: client.keyId,
				scopes: [],
				mustChangePassword: false,
				displayName: null,
				ownerRole: state.ownerRole,
			};
			const role = await withAuthorityDeadline(resolveEffectiveRole(identity, mode));
			if (!newest(client)) continue;
			client.connectedMode ??= mode;
			client.reader = { actor: { userId: client.userId, label: "api_key", role, mode }, mode };
		}
	} catch (err) {
		// Fail closed: with no reader a restricted socket is delivered nothing until a refresh succeeds.
		for (const client of withKeys) if (newest(client)) client.reader = null;
		throw err;
	}
}

/**
 * Resolves who each unrestricted socket is acting as, for the `watcherOpen` rule only: a role from the
 * key's owner or the signed-in user, under the current mode. A key handed to someone else closes its
 * socket (as for a restricted one); a key that is gone, or a refresh that fails, leaves the socket with
 * no reader, so it is told nothing about watcher requests until the next successful refresh.
 */
async function refreshWatcherReaders(targets: WsClient[]): Promise<void> {
	const plain = targets.filter((client) => !client.restricted);
	if (plain.length === 0) return;
	// Heartbeats and explicit revalidations overlap. Each socket takes a ticket now, and only the
	// newest ticket may apply a result, so a slow older read can't restore a reader a newer refresh
	// demoted or cleared.
	const tickets = new Map(plain.map((client) => [client, ++client.refreshSeq] as const));
	const newest = (client: WsClient) => tickets.get(client) === client.refreshSeq;
	try {
		const keyIds = [...new Set(plain.flatMap((c) => (c.keyId ? [c.keyId] : [])))];
		const humanIds = [...new Set(plain.flatMap((c) => (!c.keyId && c.userId ? [c.userId] : [])))];
		const [keyStates, mode, humanRows] = await withAuthorityDeadline(
			Promise.all([
				getApiKeyLiveStates(keyIds),
				getMode(),
				// An async wrapper: a synchronous throw from the query builder must reject this promise, not
				// escape while the other two lookups are still running unobserved.
				(async () =>
					humanIds.length === 0
						? []
						: getDb()
								.select({ id: users.id, role: users.role })
								.from(users)
								.where(inArray(users.id, humanIds)))(),
			]),
		);
		const humanRoles = new Map(humanRows.map((row) => [row.id, row.role]));
		for (const client of plain) {
			if (!newest(client)) continue;
			const keyState = client.keyId ? keyStates.get(client.keyId) : undefined;
			if (client.keyId && !keyState?.isActive) {
				client.watcherReader = null;
				continue;
			}
			if (keyState && keyState.ownerUserId !== client.userId) {
				client.watcherReader = null;
				closeClient(client, "api_key_owner_changed", WS_CLOSE_AUTHORITY_CHANGED);
				continue;
			}
			const identity: AuthUser = {
				source: client.keyId ? "api_key" : "local",
				name: "ws",
				userId: client.userId,
				keyId: client.keyId,
				scopes: [...client.scopes],
				mustChangePassword: false,
				displayName: null,
				ownerRole: keyState?.ownerRole ?? null,
				role:
					client.userId && !client.keyId && humanRoles.get(client.userId) === "admin"
						? "admin"
						: "user",
			};
			const role = await withAuthorityDeadline(resolveEffectiveRole(identity, mode));
			if (!newest(client)) continue;
			client.watcherReader = {
				actor: { userId: client.userId, label: client.keyId ? "api_key" : "user", role, mode },
				mode,
			};
		}
	} catch (err) {
		for (const client of plain) if (newest(client)) client.watcherReader = null;
		logSweepFailure("ws_watcher_reader_failed", err);
	}
}

async function sweepRestrictedSockets(): Promise<void> {
	const restricted = [...clients.values()].filter((client) => client.restricted);
	if (restricted.length === 0) return;
	for (const client of restricted) client.epoch++;
	await refreshRestrictedReaders(restricted);
	// A subscribe judged before the readers were refreshed looks again.
	for (const client of restricted) client.epoch++;

	// Only the subscriptions that existed now are judged; one added while this
	// sweep runs was judged on its own and isn't ours to drop.
	const held = new Map(
		restricted.map((client) => [client, [...client.channels].filter(isSessionChannel)] as const),
	);
	const owners = await sessionOwners([...held.values()].flat().map(sessionIdOf));
	for (const [client, channels] of held) {
		const reader = client.reader;
		if (!reader || !clients.has(client.ws)) continue;
		for (const channel of channels) {
			const row = owners.get(sessionIdOf(channel));
			if (!row || !canReadSession(reader.actor, row)) client.channels.delete(channel);
		}
	}
}

/** The server's WebSocket handlers and limits, shared by the real server and the tests that drive it. */
export const wsHandlers = {
	open: handleWsOpen,
	message: handleWsMessage,
	close: handleWsClose,
	maxPayloadLength: WS_MAX_INBOUND_BYTES,
};

// Get current connection count
export function getConnectionCount(): number {
	return clients.size;
}

// A-M3: sessionBus-subscriber interface. This interface is the minimal
// subset of EventEmitter<SessionBusEvents> that initWsBroadcaster needs,
// expressed as a structural type so ws/handler has no import dependency on
// notifier (which imports broadcast from here — keeping the graph acyclic).
interface SessionBusLike {
	on(event: "session_created", listener: (session: Session) => void): void;
	on(event: "session_updated", listener: (session: Session) => void): void;
	on(
		event: "session_event",
		listener: (payload: { sessionId: string; event: SessionEvent; late?: true }) => void,
	): void;
}

// M1: track which bus instances have already been wired. Using a WeakSet so
// each distinct bus object can be initialized exactly once — this allows tests
// to use independent FakeBus instances while still preventing double-init of
// the production singleton.
const initializedBuses = new WeakSet<object>();

/** How long a push waits for its machine lookup before going out unstamped. */
export const WS_ANNOTATE_TIMEOUT_MS = 250;
/** Most machine lookups allowed in flight at once; past it pushes go out unstamped without asking. */
export const WS_ANNOTATE_MAX_IN_FLIGHT = 200;

/**
 * Runs each annotation in turn over the pushed session. One that throws is logged and skipped, so the
 * others still apply and the row is never sent with a half-written field.
 */
export function composeAnnotations(
	...steps: Array<(session: Session) => Promise<Session>>
): (session: Session) => Promise<Session> {
	return async (session) => {
		let annotated = session;
		for (const step of steps) {
			try {
				annotated = await step(annotated);
			} catch (err) {
				console.error(
					JSON.stringify({
						kind: "ws_annotate_failed",
						level: "error",
						error: err instanceof Error ? err.message : String(err),
					}),
				);
			}
		}
		return annotated;
	};
}

export interface WsBroadcasterOptions {
	annotate?: (session: Session) => Promise<Session>;
	annotateTimeoutMs?: number;
	annotateMaxInFlight?: number;
}

/**
 * Wire up the WS broadcaster as a single subscriber on the in-process
 * session bus. Call once at startup (index.ts). notifier.ts only emits
 * to sessionBus; this function fans those events out to WS clients.
 *
 * A-M3: sessionBus is now the single source of truth for WS broadcasts.
 * notifier.ts no longer calls broadcast() or broadcastToSession() directly
 * for session-state events — only notifyChannel() retains a direct call
 * for channel-typed messages that have no session-state semantics.
 *
 * M1: idempotent — calling with the same bus object a second time is a no-op
 * (logs a warning). Prevents listener accumulation on hot-reload or accidental
 * double-init.
 *
 * `annotate` adds what a pushed session row can't carry itself (its machine and its `watcherOpen`,
 * which the composition root supplies). The broadcaster stays ignorant of how.
 *
 * Order matters within one session (its creation must reach a dashboard before its first event, and
 * a row must not pass an event that was queued before it), so each session has its own queue and one
 * drain at a time. A drain takes everything queued at that moment as one batch and makes ONE lookup,
 * on the batch's newest row; the lookup's additions are applied to every row in the batch, and every
 * row and event is then delivered in arrival order. Nothing is merged or dropped, so a transition
 * that exists only in an earlier row (working -> idle -> working) still reaches the client. The
 * lookup is paid per batch, not per frame, so a queue drains at the rate frames arrive however slow
 * the lookup is.
 *
 * Batch-stamp semantics: every row in a batch carries the NEWEST lookup's `watcherOpen`, which is at
 * least as new as every frame in the batch. Clients must read `watcherOpen` as state, not as an edge
 * between consecutive frames: iOS does (APDomain/WireBridge.swift) and detects no edges on it, and
 * the web doesn't read it at all. A row's own fields (status, waitKind, ...) are never rewritten.
 *
 * A lookup is given up on after a short timeout (the rows go out as they were; a missing field is
 * read as "can't tell"), at most a bounded number are in flight, and a lookup that fails or throws
 * sends the rows as they were, so a hung database stalls neither the feed nor the queue. An event
 * for a session with nothing queued is sent at once. `turn_settled` and `inbox_changed` don't use
 * this queue at all: they are not session frames and are sent at once, by design. Without
 * `annotate` every push is sent at once, untouched.
 */
export function initWsBroadcaster(bus: SessionBusLike, options?: WsBroadcasterOptions): void {
	if (initializedBuses.has(bus)) {
		console.warn(JSON.stringify({ kind: "ws_broadcaster_double_init", level: "warn" }));
		return;
	}
	initializedBuses.add(bus);

	const annotate = options?.annotate;
	const timeoutMs = options?.annotateTimeoutMs ?? WS_ANNOTATE_TIMEOUT_MS;
	const maxInFlight = options?.annotateMaxInFlight ?? WS_ANNOTATE_MAX_IN_FLIGHT;
	// Per session: what is waiting to go out, in arrival order, and whether a drain is running. A drain
	// takes everything queued at that moment as one batch, looks up once for the batch, and delivers
	// every frame in order. A lookup is therefore paid per batch, not per frame, so the queue drains
	// at the rate frames arrive however slow the lookup is, and no frame is dropped or merged.
	type Queued =
		| { kind: "row"; type: "session_created" | "session_updated"; session: Session }
		| { kind: "event"; event: SessionEvent };
	const queues = new Map<string, Queued[]>();
	let inFlight = 0;

	/** The row with its machine, or as it was when the lookup fails, hangs or isn't allowed. */
	const stamped = (session: Session): Promise<Session> => {
		if (!annotate || inFlight >= maxInFlight) return Promise.resolve(session);
		inFlight += 1;
		let lookup: Promise<Session>;
		try {
			lookup = annotate(session);
		} catch (err) {
			lookup = Promise.reject(err);
		}
		void lookup.then(
			() => {
				inFlight -= 1;
			},
			() => {
				inFlight -= 1;
			},
		);
		return new Promise<Session>((resolve) => {
			const timer = setTimeout(() => resolve(session), timeoutMs);
			lookup.then(
				(row) => {
					clearTimeout(timer);
					resolve(row);
				},
				(err) => {
					clearTimeout(timer);
					console.error(
						JSON.stringify({
							kind: "ws_annotate_failed",
							level: "error",
							error: err instanceof Error ? err.message : String(err),
						}),
					);
					resolve(session);
				},
			);
		});
	};

	/** What the lookup added to the batch's newest row (machine, watcherOpen): applied to every row in it. */
	const addedBy = (before: Session, after: Session): Partial<Session> => {
		const delta: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(after)) {
			if ((before as unknown as Record<string, unknown>)[key] !== value) delta[key] = value;
		}
		return delta as Partial<Session>;
	};

	const drain = async (sessionId: string) => {
		for (;;) {
			const queue = queues.get(sessionId);
			if (!queue || queue.length === 0) {
				queues.delete(sessionId);
				return;
			}
			const batch = queue.splice(0);
			const newest = [...batch].reverse().find((item) => item.kind === "row");
			let delta: Partial<Session> = {};
			if (newest?.kind === "row") delta = addedBy(newest.session, await stamped(newest.session));
			for (const item of batch) {
				try {
					if (item.kind === "row") {
						broadcast(item.type, { session: { ...item.session, ...delta } });
					} else {
						broadcastToSession(sessionId, "new_event", item.event);
					}
				} catch {
					// One frame failing to go out must not hold up the rest of the batch.
				}
			}
		}
	};

	const enqueue = (sessionId: string, item: Queued) => {
		const queue = queues.get(sessionId);
		if (queue) {
			queue.push(item);
			return;
		}
		queues.set(sessionId, [item]);
		void drain(sessionId);
	};

	const pushSession = (type: "session_created" | "session_updated", session: Session) => {
		if (!annotate) {
			broadcast(type, { session });
			return;
		}
		enqueue(session.sessionId, { kind: "row", type, session });
	};

	bus.on("session_created", (session) => pushSession("session_created", session));

	bus.on("session_updated", (session) => pushSession("session_updated", session));

	bus.on("session_event", ({ sessionId, event }) => {
		if (annotate && queues.has(sessionId)) {
			enqueue(sessionId, { kind: "event", event });
			return;
		}
		broadcastToSession(sessionId, "new_event", event);
	});
}
