/**
 * Owner-of-record rule for supervisor writes (AGEN-15, D4/D5/D8/D17).
 *
 * Rule (D5): a session's owner is (1) the supervisor that claimed the launch
 * whose launch_correlation_id equals the session id, regardless of that
 * launch's status; else (2) the managed_sessions row's supervisor_id; else
 * (3) nobody. The launch claimant outranks a rebound managed row, which is
 * what makes this rule self-healing against a legacy hijack with no
 * migration (D8/D11).
 *
 * This module is a leaf (D17): it imports only drizzle-orm, ../db/client.js,
 * ../db/schema/index.js and ./supervisor-liveness.js (itself pure). That's what lets launch-dispatch.ts reuse
 * findLaunchRowByCorrelationId without an import cycle
 * (launch-dispatch.ts -> managed-session-state.ts -> session-ownership.ts).
 * A source-scan test in session-ownership.test.ts enforces this structurally.
 *
 * It never reads authUser or config.disableAuth (D9) — ownership is
 * evaluated identically whether or not auth is enabled.
 */
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { launchRequests, managedSessions, sessions, supervisors } from "../db/schema/index.js";
import { lockSessionUsage } from "./session-usage-lock.js";
import { isSupervisorLive } from "./supervisor-liveness.js";

export type SessionOwnershipReason = "foreign_owner" | "no_owner" | "launch_mismatch";

export class SessionOwnershipError extends Error {
	readonly reason: SessionOwnershipReason;

	constructor(reason: SessionOwnershipReason, message?: string) {
		super(message ?? reason);
		this.name = "SessionOwnershipError";
		this.reason = reason;
	}
}

/**
 * Status-agnostic point lookup on the unique launch_correlation_id (D17).
 * Returns the raw row — callers that care about launch status (e.g. the
 * resolver's "pending" filter) apply that filter themselves.
 */
export async function findLaunchRowByCorrelationId(
	sessionId: string,
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any = getDb(),
): Promise<typeof launchRequests.$inferSelect | null> {
	const [row] = await db
		.select()
		.from(launchRequests)
		.where(eq(launchRequests.launchCorrelationId, sessionId))
		.limit(1);
	return row ?? null;
}

/**
 * The select-side expression of the owner-of-record rule (D8): the launch
 * claimant if one exists for this managed row, else the managed row's own
 * supervisor_id. Phase 2's `sessionOwnedBy` is the where-side predicate of
 * the same rule — the parity test in session-ownership.test.ts pins the two
 * together.
 */
export const sessionOwnerSql = sql<string>`coalesce(${launchRequests.claimedBySupervisorId}, ${managedSessions.supervisorId})`;

/** Join condition linking a managed row to the launch that shares its session id. */
export const ownerLaunchJoin = eq(launchRequests.launchCorrelationId, managedSessions.sessionId);

/**
 * The where-side predicate of the same owner-of-record rule `sessionOwnerSql`
 * expresses (D8): index-friendly `OR`/`IS NULL` form, logically identical to
 * `sessionOwnerSql = supervisorId` but written so the planner can use a plain
 * column comparison instead of evaluating `coalesce(...)` per row. Two
 * independently-written expressions of the same rule can still drift from
 * each other even though neither can drift from `resolveSessionOwner` (which
 * executes `sessionOwnerSql` directly) — the parity test in
 * session-ownership.test.ts pins them together.
 */
export function sessionOwnedBy(supervisorId: string): SQL {
	return or(
		eq(launchRequests.claimedBySupervisorId, supervisorId),
		and(
			isNull(launchRequests.claimedBySupervisorId),
			eq(managedSessions.supervisorId, supervisorId),
		),
	) as SQL;
}

/** Join condition linking a managed row to its owner-of-record supervisor. */
const ownerSupervisorJoin = eq(supervisors.id, sessionOwnerSql);

interface OwnerHostRow {
	sessionId: string;
	hostId: string | null;
	lease: string | null;
	enrollmentState: string | null;
	lastHeartbeatAt: string | null;
}

/** The one query behind both host readers: each managed session joined to its owner-of-record host. */
async function readOwnerHostRows(
	sessionIds: readonly string[],
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any,
): Promise<OwnerHostRow[]> {
	return db
		.select({
			sessionId: managedSessions.sessionId,
			hostId: supervisors.id,
			lease: supervisors.heartbeatLeaseExpiresAt,
			enrollmentState: supervisors.enrollmentState,
			lastHeartbeatAt: supervisors.lastHeartbeatAt,
		})
		.from(managedSessions)
		.leftJoin(launchRequests, ownerLaunchJoin)
		.leftJoin(supervisors, ownerSupervisorJoin)
		.where(inArray(managedSessions.sessionId, [...sessionIds]));
}

/**
 * Batch "is this managed session's owner of record connected?" (D18, F20).
 * A key is present iff `sessionId` has a managed_sessions row; its value is
 * true iff the owner of record's heartbeat lease is unexpired at `nowMs`
 * (`isSupervisorLive`; an owner id with no supervisors row is false).
 * Unmanaged sessions are simply absent, matching every existing caller's
 * `.get(id)` -> undefined semantics for "not managed".
 */
export async function getSessionOwnerConnections(
	sessionIds: readonly string[],
	nowMs: number = Date.now(),
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any = getDb(),
): Promise<Map<string, boolean>> {
	if (sessionIds.length === 0) return new Map();
	const result = new Map<string, boolean>();
	for (const row of await readOwnerHostRows(sessionIds, db)) {
		result.set(row.sessionId, isSupervisorLive(row.lease, row.enrollmentState, nowMs));
	}
	return result;
}

/**
 * `live`: the owner's lease is unexpired. `offline`: the host exists but its
 * lease has run out, so it may come back. `gone`: no host row, or revoked.
 */
export type SessionHostState = "live" | "offline" | "gone";

/** Same shape as `HostControl` in shared/types.ts; this module stays a leaf, so it declares its own. */
export interface SessionHostStatus {
	state: SessionHostState;
	/** The owner host's last heartbeat; null when the host is gone or never beat. */
	lastSeenAt: string | null;
}

/**
 * Batch host state for managed sessions, from the same query as
 * `getSessionOwnerConnections` (so the two can't disagree about which host
 * owns a session) and the same liveness rule. Unmanaged sessions are absent.
 * Pass the transaction handle as `db` inside a locked body; the default is
 * the shared connection.
 */
export async function getSessionOwnerHostStates(
	sessionIds: readonly string[],
	nowMs: number = Date.now(),
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any = getDb(),
): Promise<Map<string, SessionHostStatus>> {
	if (sessionIds.length === 0) return new Map();
	const result = new Map<string, SessionHostStatus>();
	for (const row of await readOwnerHostRows(sessionIds, db)) {
		const state = classifyHost(row.hostId !== null, row.lease, row.enrollmentState, nowMs);
		result.set(row.sessionId, { state, lastSeenAt: state === "gone" ? null : row.lastHeartbeatAt });
	}
	return result;
}

/** The one classifier of a host row: gone (no row, or revoked), else live or offline by its lease. */
function classifyHost(
	exists: boolean,
	lease: string | null,
	enrollmentState: string | null,
	nowMs: number,
): SessionHostState {
	if (!exists || enrollmentState === "revoked") return "gone";
	return isSupervisorLive(lease, enrollmentState, nowMs) ? "live" : "offline";
}

export interface HostStateRead {
	state: SessionHostState;
	ownerUserId: string | null;
	enrollmentState: string | null;
	/** The host's own report, uncleaned: the caller reads it through the capability cleaner. */
	capabilities: unknown;
	trustedRoots: unknown;
	/** What the supervisor reports as its `os.platform()`; null when the host row is gone. */
	platform: string | null;
}

/**
 * One host's state by id, by the same rule `getSessionOwnerHostStates` uses (a lease that has run out is
 * offline whatever the stored status column says; no row, or revoked, is gone). Pass the transaction handle
 * inside a locked body.
 */
export async function readHostState(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any,
	supervisorId: string,
	nowMs: number = Date.now(),
): Promise<HostStateRead> {
	const [row] = await db
		.select({
			lease: supervisors.heartbeatLeaseExpiresAt,
			enrollmentState: supervisors.enrollmentState,
			ownerUserId: supervisors.ownerUserId,
			capabilities: supervisors.capabilities,
			trustedRoots: supervisors.trustedRoots,
			platform: supervisors.platform,
		})
		.from(supervisors)
		.where(eq(supervisors.id, supervisorId))
		.limit(1);
	return {
		state: classifyHost(Boolean(row), row?.lease ?? null, row?.enrollmentState ?? null, nowMs),
		ownerUserId: row?.ownerUserId ?? null,
		enrollmentState: row?.enrollmentState ?? null,
		capabilities: row?.capabilities ?? null,
		trustedRoots: row?.trustedRoots ?? null,
		platform: row?.platform ?? null,
	};
}

/**
 * The sessions whose managed_state is in `states` AND whose owner of record
 * is connected at `nowMs` (D18, F19), with each session's last activity.
 * Used by the lifecycle sweep to decide which sessions a live supervisor is
 * still running. One statement: revoked owners are cut in SQL (a safe
 * superset, revoked is never live) and the lease check runs in JS, so the
 * liveness rule has a single evaluator. A managed row with no sessions row
 * drops out; the sweep only updates sessions.
 */
export async function listLiveOwnedManagedSessions(
	states: readonly string[],
	nowMs: number = Date.now(),
): Promise<{ sessionId: string; lastActivityAt: string }[]> {
	if (states.length === 0) return [];

	const rows = await getDb()
		.select({
			sessionId: managedSessions.sessionId,
			lastActivityAt: sessions.lastActivityAt,
			lease: supervisors.heartbeatLeaseExpiresAt,
			enrollmentState: supervisors.enrollmentState,
		})
		.from(managedSessions)
		.leftJoin(launchRequests, ownerLaunchJoin)
		.innerJoin(supervisors, ownerSupervisorJoin)
		.innerJoin(sessions, eq(sessions.sessionId, managedSessions.sessionId))
		.where(
			and(
				inArray(managedSessions.managedState, [...states]),
				ne(supervisors.enrollmentState, "revoked"),
			),
		);

	return rows
		.filter((row) => isSupervisorLive(row.lease, row.enrollmentState, nowMs))
		.map((row) => ({ sessionId: row.sessionId, lastActivityAt: row.lastActivityAt }));
}

/**
 * The host a session runs on, by the owner-of-record rule: the supervisor that
 * claimed the launch for this session id, else the managed row's supervisor.
 * That covers the gap between the session row and its managed row, when only
 * the claimed launch names a host. Null when neither does (or the supervisor
 * row is gone). `ownerUserId` is the host's owner, null when it has none.
 * One statement.
 */
export async function resolveSessionHost(
	sessionId: string,
): Promise<{ ownerUserId: string | null } | null> {
	const hostId = sql`coalesce(
		(select ${launchRequests.claimedBySupervisorId} from ${launchRequests} where ${launchRequests.launchCorrelationId} = ${sessionId} limit 1),
		(select ${managedSessions.supervisorId} from ${managedSessions} where ${managedSessions.sessionId} = ${sessionId} limit 1)
	)`;
	const [row] = await getDb()
		.select({ ownerUserId: supervisors.ownerUserId })
		.from(supervisors)
		.where(eq(supervisors.id, hostId))
		.limit(1);
	return row ? { ownerUserId: row.ownerUserId ?? null } : null;
}

/**
 * Whether a launch row is the carrier of a continued Claude session (a fork): `boundObservedSession` is written
 * only by the takeover's settle, in the same transaction that marks the session row `forkedFromSessionId`.
 */
function isForkLaunch(launch: { agentType?: string | null; metadata?: unknown } | null): boolean {
	return (
		launch?.agentType === "claude_code" &&
		(launch.metadata as Record<string, unknown> | null | undefined)?.boundObservedSession === true
	);
}

/**
 * The owner of record for a session and whether the session is a fork, in the one statement the owner read
 * already was (the launch row is joined anyway). Null owner: nobody owns it.
 */
export async function resolveSessionOwnerInfo(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any,
	sessionId: string,
): Promise<{ owner: string | null; isFork: boolean; launchAgentType: string | null }> {
	const [managedOwnerRow] = await db
		.select({
			owner: sessionOwnerSql,
			launchAgentType: launchRequests.agentType,
			launchMetadata: launchRequests.metadata,
		})
		.from(managedSessions)
		.leftJoin(launchRequests, ownerLaunchJoin)
		.where(eq(managedSessions.sessionId, sessionId))
		.limit(1);
	if (managedOwnerRow) {
		return {
			owner: managedOwnerRow.owner ?? null,
			isFork: isForkLaunch({
				agentType: managedOwnerRow.launchAgentType,
				metadata: managedOwnerRow.launchMetadata,
			}),
			launchAgentType: managedOwnerRow.launchAgentType ?? null,
		};
	}

	const launch = await findLaunchRowByCorrelationId(sessionId, db);
	return {
		owner: launch?.claimedBySupervisorId ?? null,
		isFork: isForkLaunch(launch ?? null),
		launchAgentType: launch?.agentType ?? null,
	};
}

/**
 * Resolve the owner of record for a session (D5). Returns null when nobody
 * owns it (no managed row and no claimed launch).
 */
export async function resolveSessionOwner(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any,
	sessionId: string,
): Promise<string | null> {
	return (await resolveSessionOwnerInfo(db, sessionId)).owner;
}

/**
 * Throws unless `supervisorId` is the owner of record for `sessionId`, and
 * (when `opts.launchRequestId` is supplied) that id either matches the
 * managed row's existing stored value or names a launch claimed by
 * `supervisorId` for this exact session (D6). Callers must invoke this
 * before any write.
 */
export async function assertSupervisorCanWriteSession(
	supervisorId: string,
	sessionId: string,
	opts?: { launchRequestId?: string | null },
): Promise<void> {
	await assertSupervisorCanWriteSessionInfo(supervisorId, sessionId, opts);
}

/**
 * The same check, and it says whether the session is a continued Claude session (a fork), read in the owner
 * statement the check already makes. For a writer that must treat a fork's rows differently.
 */
export async function assertSupervisorCanWriteSessionInfo(
	supervisorId: string,
	sessionId: string,
	opts?: { launchRequestId?: string | null },
): Promise<{ isFork: boolean; launchAgentType: string | null }> {
	const { owner, isFork, launchAgentType } = await resolveSessionOwnerInfo(getDb(), sessionId);
	if (owner === null) {
		throw new SessionOwnershipError("no_owner", `No owner of record for session ${sessionId}`);
	}
	if (owner !== supervisorId) {
		throw new SessionOwnershipError(
			"foreign_owner",
			`Session ${sessionId} is owned by a different supervisor`,
		);
	}

	const launchRequestId = opts?.launchRequestId;
	if (!launchRequestId) return { isFork, launchAgentType };

	const [managedRow] = await getDb()
		.select({ launchRequestId: managedSessions.launchRequestId })
		.from(managedSessions)
		.where(eq(managedSessions.sessionId, sessionId))
		.limit(1);
	if (managedRow && managedRow.launchRequestId === launchRequestId) {
		return { isFork, launchAgentType };
	}

	const [launchRow] = await getDb()
		.select()
		.from(launchRequests)
		.where(eq(launchRequests.id, launchRequestId))
		.limit(1);
	if (
		!launchRow ||
		launchRow.claimedBySupervisorId !== supervisorId ||
		launchRow.launchCorrelationId !== sessionId
	) {
		throw new SessionOwnershipError(
			"launch_mismatch",
			`launchRequestId ${launchRequestId} does not name a launch ${supervisorId} claimed for session ${sessionId}`,
		);
	}
	return { isFork, launchAgentType };
}

/**
 * A managed row that stands for this id in any way: the session itself, or a row whose provider thread or
 * provider session is this id (a launched session whose thread is the id being claimed). Any of them means
 * the id is already managed.
 */
export async function findManagedRowForThread(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	db: any,
	id: string,
): Promise<typeof managedSessions.$inferSelect | null> {
	const [row] = await db
		.select()
		.from(managedSessions)
		.where(
			or(
				eq(managedSessions.sessionId, id),
				eq(managedSessions.providerThreadId, id),
				eq(managedSessions.providerSessionId, id),
			),
		)
		.limit(1);
	return row ?? null;
}

/** A takeover lost its race: another transaction made the launch or the managed row for this session first. */
export class SessionAlreadyBoundError extends Error {
	constructor() {
		super("session already bound");
		this.name = "SessionAlreadyBoundError";
	}
}

/**
 * Makes `values.managed.supervisorId` the owner of record for an observed session, in the caller's
 * transaction: a completed launch row whose correlation id is the session id and whose claimant is the
 * host (that alone decides ownership, `resolveSessionOwner`'s first rule), then the managed row. Both
 * inserts are conditional on the unique keys, so of two racing takeovers one writes and the other gets a
 * lost insert, which throws and rolls its transaction back. The caller builds the rows.
 */
export async function claimObservedSession(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	tx: any,
	values: {
		launch: typeof launchRequests.$inferInsert;
		managed: typeof managedSessions.$inferInsert;
	},
): Promise<void> {
	await lockSessionUsage(tx, values.managed.sessionId);
	const launched = await tx
		.insert(launchRequests)
		.values(values.launch)
		.onConflictDoNothing()
		.returning({ id: launchRequests.id });
	if (launched.length === 0) throw new SessionAlreadyBoundError();
	const managed = await tx
		.insert(managedSessions)
		.values(values.managed)
		.onConflictDoNothing()
		.returning({ sessionId: managedSessions.sessionId });
	if (managed.length === 0) throw new SessionAlreadyBoundError();
}

/**
 * Undoes `claimObservedSession` for a takeover that failed: deletes the managed row that names this launch
 * and the launch row, and only a launch the takeover itself made (`metadata.boundObservedSession`, the
 * session's own correlation id). A launched session's rows, a row already managed for another launch and a
 * launch without the flag are never touched; the session row and its events are left as they were. Returns
 * whether it released anything. There is no `Actor` on a sweep, so it logs its own line, carrying who pressed
 * the button.
 */
export async function releaseObservedBinding(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	tx: any,
	input: { sessionId: string; launchRequestId: string; reason: string },
): Promise<boolean> {
	await lockSessionUsage(tx, input.sessionId);
	const launch = await findLaunchRowByCorrelationId(input.sessionId, tx);
	const metadata = (launch?.metadata ?? null) as Record<string, unknown> | null;
	if (!launch || launch.id !== input.launchRequestId || metadata?.boundObservedSession !== true) {
		return false;
	}
	await tx
		.delete(managedSessions)
		.where(
			and(
				eq(managedSessions.sessionId, input.sessionId),
				eq(managedSessions.launchRequestId, launch.id),
			),
		);
	await tx.delete(launchRequests).where(eq(launchRequests.id, launch.id));
	console.log(
		JSON.stringify({
			kind: "session_takeover_released",
			level: "info",
			sessionId: input.sessionId,
			launchRequestId: launch.id,
			reason: input.reason,
			boundByUserId: metadata.boundByUserId ?? null,
		}),
	);
	return true;
}
