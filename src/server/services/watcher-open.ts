/**
 * What "a watcher request is open for this session" means, in one place.
 *
 * Open is `awaiting_reply` and not overdue: the inbox lists exactly those
 * (`listAllOpenHitl`), and every reader here goes through the same predicate so
 * the session rows, the stats, the Live Activity and the inbox cannot disagree
 * in the window between a request's expiry and the sweep that closes it.
 *
 * Hides the status value, the fallback for rows with no `expires_at`, and the two
 * timestamp shapes a `created_at` can have.
 */
import {
	type SQL,
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	like,
	lte,
	not,
	notLike,
	or,
	sql,
} from "drizzle-orm";
import type { Session } from "../../shared/types.js";
import { getDb } from "../db/client.js";
import { aiHitlRequests, managedSessions, sessions } from "../db/schema/index.js";
import { mapManagedSession } from "./managed-session-state.js";
import { notifySessionUpdated } from "./notifier.js";

/**
 * How long an open request can still be answered. An answer sends a prompt the watcher wrote for the
 * session as it was then; a day later that is a guess about a different moment.
 */
export const HITL_TTL_MS = 24 * 60 * 60 * 1000;

/** Most session ids one lookup names; a longer list is read in several statements. */
const WATCHER_LOOKUP_CHUNK = 500;

/** Rows whose time is up, in SQL: past `expires_at`, or with none and created more than a day ago. */
export function overdue(now: Date): SQL {
	const nowIso = now.toISOString();
	const cutoffIso = new Date(now.getTime() - HITL_TTL_MS).toISOString();
	const cutoffSpace = `${cutoffIso.slice(0, 10)} ${cutoffIso.slice(11, 19)}`;
	return or(
		and(isNotNull(aiHitlRequests.expiresAt), lte(aiHitlRequests.expiresAt, nowIso)),
		and(
			isNull(aiHitlRequests.expiresAt),
			// created_at is an ISO string when the service wrote it and "YYYY-MM-DD HH:MM:SS" when the database did
			or(
				and(like(aiHitlRequests.createdAt, "%T%"), lte(aiHitlRequests.createdAt, cutoffIso)),
				and(notLike(aiHitlRequests.createdAt, "%T%"), lte(aiHitlRequests.createdAt, cutoffSpace)),
			),
		),
	) as SQL;
}

/** A request row that can still be answered. */
export function openRequestCondition(now: Date): SQL {
	return and(eq(aiHitlRequests.status, "awaiting_reply"), not(overdue(now))) as SQL;
}

/** An `EXISTS` over the open requests of the session the given column names. */
export function openWatcherCondition(sessionIdColumn: SQL | SQL.Aliased | object, now: Date): SQL {
	return sql`EXISTS (SELECT 1 FROM ${aiHitlRequests} WHERE ${aiHitlRequests.sessionId} = ${sessionIdColumn} AND ${openRequestCondition(now)})`;
}

/** The sessions among `ids` that have an open request. DB errors propagate: none is "closed". */
export async function openWatcherSessionIds(
	ids: readonly string[],
	now: Date = new Date(),
): Promise<Set<string>> {
	const open = new Set<string>();
	const unique = [...new Set(ids)];
	for (let start = 0; start < unique.length; start += WATCHER_LOOKUP_CHUNK) {
		const rows = await getDb()
			.select({ sessionId: aiHitlRequests.sessionId })
			.from(aiHitlRequests)
			.where(
				and(
					inArray(aiHitlRequests.sessionId, unique.slice(start, start + WATCHER_LOOKUP_CHUNK)),
					openRequestCondition(now),
				),
			);
		for (const row of rows) open.add(row.sessionId);
	}
	return open;
}

/**
 * A pushed session with its `watcherOpen` stamped, read when the frame is sent so the
 * value is never older than the database. A session that is no longer stored goes out
 * as it came. The socket fan-out strips it for anyone who can't read the session.
 */
export async function stampWatcherOpen(session: Session): Promise<Session> {
	const [row] = await getDb()
		.select({ sessionId: sessions.sessionId })
		.from(sessions)
		.where(eq(sessions.sessionId, session.sessionId))
		.limit(1);
	if (!row) return session;
	const open = await openWatcherSessionIds([session.sessionId]);
	return { ...session, watcherOpen: open.has(session.sessionId) } as Session;
}

/**
 * Tells open clients that a request opened, closed or lapsed: re-reads each session and
 * sends the ordinary `session_updated`, which then picks up `watcherOpen` as it goes out.
 * Failing is logged and swallowed; the app's next re-read recovers it.
 */
export async function broadcastWatcherChange(sessionIds: Iterable<string>): Promise<void> {
	const ids = [...new Set(sessionIds)];
	if (ids.length === 0) return;
	try {
		const rows = await getDb().select().from(sessions).where(inArray(sessions.sessionId, ids));
		const managedRows = await getDb()
			.select()
			.from(managedSessions)
			.where(inArray(managedSessions.sessionId, ids));
		const managedById = new Map(managedRows.map((row) => [row.sessionId, mapManagedSession(row)]));
		for (const row of rows) {
			notifySessionUpdated({ ...row, managedSession: managedById.get(row.sessionId) ?? null });
		}
	} catch (err) {
		console.error(
			JSON.stringify({
				kind: "watcher_change_broadcast_failed",
				level: "error",
				error: err instanceof Error ? err.message : String(err),
			}),
		);
	}
}
