/**
 * Analysis consent (AGEN-165, D2/D3): the only module that names `analysis_consents`.
 *
 * A session is analysable only while a consent row exists whose `granted_for_owner_id` still matches the
 * session's owner (null-safe) and, for a given run, was granted no later than the run was created. A database
 * trigger deletes the row on any owner change, so a consent never carries over to someone else's work; the owner
 * match in `validConsentCondition` is defence in depth.
 *
 * Grants and withdrawals run under the admin lock (the one `setMode` takes), so they order with the solo to team
 * switch. A locked body awaits only `tx` calls.
 */
import {
	type AnyColumn,
	type SQL,
	type SQLWrapper,
	and,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { Actor, InstanceModeName } from "../../../auth/actor.js";
import { config } from "../../../config.js";
import { withAdminLock } from "../../../db/admin-lock.js";
import { getDb } from "../../../db/client.js";
import { analysisConsents, sessions } from "../../../db/schema/index.js";
import { executeRows } from "../../../db/sql-helpers.js";
import { assertCanGrantAnalysisConsent, canReadSession } from "../../authorization.js";
import { EFFECTIVE_MACHINE } from "../../effective-machine.js";
import { getMode, getModeOn } from "../../instance-mode.js";
import { sessionEventsInRange } from "./scope.js";

export const CONSENT_STATE_MAX_IDS = 200;

export type ConsentRefusalCode = "session_not_found" | "owner_changed";

export class ConsentRefusal extends Error {
	constructor(readonly code: ConsentRefusalCode) {
		super(code);
		this.name = "ConsentRefusal";
	}
}

export interface ConsentState {
	consented: boolean;
	valid: boolean;
	grantedAt: string | null;
	grantedByUserId: string | null;
}

const NO_CONSENT: ConsentState = {
	consented: false,
	valid: false,
	grantedAt: null,
	grantedByUserId: null,
};

/** `a IS NOT DISTINCT FROM b`, in the dialect's spelling. */
function nullSafeEquals(a: SQLWrapper, b: SQLWrapper): SQL {
	return config.dialect === "postgres" ? sql`${a} IS NOT DISTINCT FROM ${b}` : sql`${a} IS ${b}`;
}

/**
 * The SQL predicate for "this session has a valid consent": the row exists, was granted for the owner the
 * session has now, and, given a run's `created_at` column, was granted no later than the run was created.
 * Every reader that needs consent uses this and never reads the table itself.
 */
export function validConsentCondition(
	sessionIdColumn: AnyColumn | SQLWrapper,
	runCreatedAtColumn?: AnyColumn | SQLWrapper,
): SQL {
	const created = runCreatedAtColumn
		? sql` AND ${analysisConsents.grantedAt} <= ${runCreatedAtColumn}`
		: sql``;
	return sql`EXISTS (SELECT 1 FROM ${analysisConsents} INNER JOIN ${sessions} ON ${sessions.sessionId} = ${analysisConsents.sessionId} WHERE ${analysisConsents.sessionId} = ${sessionIdColumn} AND ${nullSafeEquals(analysisConsents.grantedForOwnerId, sessions.ownerUserId)}${created})`;
}

/** Consent state for up to 200 sessions, one statement. A session with no row is absent from the map's truthy side. */
export async function getConsentStates(ids: readonly string[]): Promise<Map<string, ConsentState>> {
	const unique = [...new Set(ids)];
	if (unique.length > CONSENT_STATE_MAX_IDS) {
		throw new RangeError(`getConsentStates takes at most ${CONSENT_STATE_MAX_IDS} ids`);
	}
	const out = new Map<string, ConsentState>();
	if (unique.length === 0) return out;
	const rows = await getDb()
		.select({
			sessionId: analysisConsents.sessionId,
			grantedAt: analysisConsents.grantedAt,
			grantedBy: analysisConsents.grantedByUserId,
			grantedFor: analysisConsents.grantedForOwnerId,
			owner: sessions.ownerUserId,
		})
		.from(analysisConsents)
		.innerJoin(sessions, eq(sessions.sessionId, analysisConsents.sessionId))
		.where(inArray(analysisConsents.sessionId, unique));
	for (const row of rows) {
		out.set(row.sessionId, {
			consented: true,
			valid: (row.grantedFor ?? null) === (row.owner ?? null),
			grantedAt: row.grantedAt,
			grantedByUserId: row.grantedBy ?? null,
		});
	}
	return out;
}

export async function getConsentState(sessionId: string): Promise<ConsentState> {
	return (await getConsentStates([sessionId])).get(sessionId) ?? NO_CONSENT;
}

export interface GrantInput {
	sessionId: string;
	/** The owner the caller read when it judged authority; an owner change since then refuses the grant. */
	expectedOwnerUserId: string | null;
	actor: Actor;
}

export interface GrantResult {
	grantedAt: string;
	/** False when a valid consent already stood and was left as it was (idempotent). */
	created: boolean;
}

/**
 * Grants consent. Under the admin lock: re-reads the session (row-locked on Postgres), the owner and the mode,
 * re-judges authority, and inserts conditionally on the owner still being the one the caller saw. A valid row
 * is left untouched; a row that is no longer valid is replaced.
 */
export async function grantConsent(input: GrantInput): Promise<GrantResult> {
	const grantedAt = new Date().toISOString();
	return withAdminLock(async (tx) => {
		const mode: InstanceModeName = await getModeOn(tx);
		const read = tx
			.select({ ownerUserId: sessions.ownerUserId })
			.from(sessions)
			.where(eq(sessions.sessionId, input.sessionId))
			.limit(1);
		const [row] = await (config.dialect === "postgres" ? read.for("update") : read);
		if (!row) throw new ConsentRefusal("session_not_found");
		const owner: string | null = row.ownerUserId ?? null;
		if (owner !== input.expectedOwnerUserId) throw new ConsentRefusal("owner_changed");
		assertCanGrantAnalysisConsent(input.actor, mode, { ownerUserId: owner });

		const [existing] = await tx
			.select({
				grantedAt: analysisConsents.grantedAt,
				grantedFor: analysisConsents.grantedForOwnerId,
			})
			.from(analysisConsents)
			.where(eq(analysisConsents.sessionId, input.sessionId))
			.limit(1);
		if (existing) {
			if ((existing.grantedFor ?? null) === owner) {
				return { grantedAt: existing.grantedAt as string, created: false };
			}
			await tx.delete(analysisConsents).where(eq(analysisConsents.sessionId, input.sessionId));
		}

		const inserted = await executeRows<{ session_id: string }>(
			tx,
			sql`INSERT INTO ${analysisConsents} (session_id, granted_for_owner_id, granted_by_user_id, granted_at)
				SELECT ${input.sessionId}, ${owner}, ${input.actor.userId}, ${grantedAt}
				WHERE EXISTS (SELECT 1 FROM ${sessions} WHERE ${sessions.sessionId} = ${input.sessionId} AND ${nullSafeEquals(sessions.ownerUserId, sql`${owner}`)})
				RETURNING session_id`,
		);
		if (inserted.length === 0) throw new ConsentRefusal("owner_changed");
		return { grantedAt, created: true };
	});
}

type WithdrawalHook = (
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withAdminLock's tx
	tx: any,
	sessionId: string,
) => Promise<void>;

const withdrawalHooks: WithdrawalHook[] = [];

/** Registers work that must happen, in the withdrawal's own transaction, when a consent is withdrawn (the run store's). */
export function registerConsentWithdrawalHook(hook: WithdrawalHook): void {
	if (!withdrawalHooks.includes(hook)) withdrawalHooks.push(hook);
}

const withdrawnListeners: Array<(sessionId: string) => void> = [];

/** Registers work to do after a withdrawal has committed (the worker aborts a call that read the session). */
export function registerConsentWithdrawnListener(listener: (sessionId: string) => void): void {
	if (!withdrawnListeners.includes(listener)) withdrawnListeners.push(listener);
}

/** Withdraws consent: deletes the row and runs the registered hooks, all under the admin lock. Idempotent. */
export async function withdrawConsent(sessionId: string): Promise<{ removed: boolean }> {
	const result = await withAdminLock(async (tx) => {
		const gone = await tx
			.delete(analysisConsents)
			.where(eq(analysisConsents.sessionId, sessionId))
			.returning({ sessionId: analysisConsents.sessionId });
		for (const hook of withdrawalHooks) await hook(tx, sessionId);
		return { removed: gone.length > 0 };
	});
	for (const listener of withdrawnListeners) {
		try {
			listener(sessionId);
		} catch {
			// A listener only hastens a stop that the guarded writes already enforce.
		}
	}
	return result;
}

/**
 * For the solo to team switch, inside its admin-lock `tx`: deletes every consent that was not granted by the
 * session's own owner (auth-off grants, grants on unowned sessions). Null-safe. Returns how many were removed.
 */
export async function voidGrantsNotByOwner(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withAdminLock's tx
	tx: any,
): Promise<number> {
	const doomed = await executeRows<{ session_id: string }>(
		tx,
		sql`SELECT ac.session_id AS session_id FROM ${analysisConsents} AS ac LEFT JOIN ${sessions} AS s ON s.session_id = ac.session_id WHERE s.owner_user_id IS NULL OR ac.granted_by_user_id IS NULL OR ac.granted_by_user_id <> s.owner_user_id`,
	);
	if (doomed.length === 0) return 0;
	const ids = doomed.map((r) => r.session_id);
	for (let i = 0; i < ids.length; i += 500) {
		await tx
			.delete(analysisConsents)
			.where(inArray(analysisConsents.sessionId, ids.slice(i, i + 500)));
	}
	return ids.length;
}

export interface ConsentedSession {
	sessionId: string;
	label: string;
	agentType: string;
	lastActivityAt: string | null;
	grantedAt: string;
	ownerUserId: string | null;
}

/** Sessions with a valid consent that the viewer may read (`canReadSession`, applied in SQL), newest activity first. */
export async function listConsentedSessions(
	viewer: Actor,
	limit: number,
): Promise<ConsentedSession[]> {
	if (viewer.role === "none") return [];
	const mode: InstanceModeName = viewer.mode ?? (await getMode());
	const narrowed =
		mode === "team" && viewer.role !== "admin"
			? or(
					isNull(sessions.ownerUserId),
					viewer.userId === null ? undefined : eq(sessions.ownerUserId, viewer.userId),
				)
			: undefined;
	const rows = await getDb()
		.select({
			sessionId: sessions.sessionId,
			displayName: sessions.displayName,
			agentType: sessions.agentType,
			lastActivityAt: sessions.lastActivityAt,
			ownerUserId: sessions.ownerUserId,
			grantedAt: analysisConsents.grantedAt,
		})
		.from(analysisConsents)
		.innerJoin(sessions, eq(sessions.sessionId, analysisConsents.sessionId))
		.where(and(validConsentCondition(sessions.sessionId), narrowed))
		.orderBy(sql`${sessions.lastActivityAt} DESC`, sessions.sessionId)
		.limit(Math.max(1, limit));
	return rows
		.filter((row) => canReadSession({ ...viewer, mode }, { ownerUserId: row.ownerUserId ?? null }))
		.map((row) => ({
			sessionId: row.sessionId,
			label: row.displayName?.trim() || row.sessionId,
			agentType: row.agentType,
			lastActivityAt: row.lastActivityAt ?? null,
			grantedAt: row.grantedAt as string,
			ownerUserId: row.ownerUserId ?? null,
		}));
}

export interface WorklogCandidate {
	sessionId: string;
	label: string;
	agentType: string;
	machine: string | null;
	projectId: string | null;
	lastActivityAt: string | null;
}

export interface WorklogCandidateQuery {
	/** Team mode: only this owner's sessions. Null: every consented session (solo, and auth off). */
	onlyOwnerUserId: string | null;
	/** `toDbTimestamp` of the window's start: a safe lower bound on `last_activity_at`. */
	startDb: string;
	/** The exact id range of the window (`resolveWindowRange`). */
	lo: number;
	hi: number;
	limit: number;
}

/**
 * A work log's candidates (AGEN-166, W2), in one statement: the consents are the outer loop, joined to `sessions`
 * by primary key. `last_activity_at >= start` is a safe prefilter (every event moved it to at least its own time
 * and nothing moves it back; a stored `T` sorts after a space, so the other timestamp form errs towards keeping a
 * row), and the `EXISTS` is a covering seek on `(session_id, id)` over the exact id range. A consent counts only
 * while it was granted for the session's current owner.
 */
export async function listWorklogCandidates(
	query: WorklogCandidateQuery,
): Promise<WorklogCandidate[]> {
	const rows = await getDb()
		.select({
			sessionId: sessions.sessionId,
			displayName: sessions.displayName,
			agentType: sessions.agentType,
			projectId: sessions.projectId,
			lastActivityAt: sessions.lastActivityAt,
			machine: EFFECTIVE_MACHINE,
		})
		.from(analysisConsents)
		.innerJoin(sessions, eq(sessions.sessionId, analysisConsents.sessionId))
		.where(
			and(
				nullSafeEquals(analysisConsents.grantedForOwnerId, sessions.ownerUserId),
				gte(sessions.lastActivityAt, query.startDb),
				query.onlyOwnerUserId === null
					? undefined
					: eq(sessions.ownerUserId, query.onlyOwnerUserId),
				sql`EXISTS (SELECT 1 FROM events WHERE ${sessionEventsInRange(sql`${sessions.sessionId}`, query.lo, query.hi)})`,
			),
		)
		.orderBy(desc(sessions.lastActivityAt), sessions.sessionId)
		.limit(query.limit);
	return rows.map((row) => ({
		sessionId: row.sessionId,
		label: row.displayName?.trim() || row.sessionId.slice(0, 8),
		agentType: row.agentType,
		machine: row.machine ?? null,
		projectId: row.projectId ?? null,
		lastActivityAt: row.lastActivityAt ?? null,
	}));
}
