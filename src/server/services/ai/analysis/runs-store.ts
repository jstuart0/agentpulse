/**
 * The analysis run store (AGEN-165, D4, D6, D12, D18): the only module that reads or writes
 * `ai_analysis_runs`, `ai_analysis_run_sessions` and `ai_analysis_quota`.
 *
 *  - Create takes the one-active-run slot and a quota unit in one transaction, never through a caught unique
 *    violation (which would abort a Postgres transaction): the insert is `ON CONFLICT DO NOTHING ... RETURNING`.
 *  - Every write that ends a run goes through `endRun`, whose guard names the state being ended. It clears
 *    the slot and, when no spend was reserved, gives the quota unit back, in the same guarded transaction, so
 *    nothing is released twice.
 *  - A run's UUID lease token is the only thing that lets the executor write; a write with a stale token
 *    matches no row.
 *  - `buildRunView` is the only producer of what a viewer sees: hidden or purged runs are tombstones.
 */
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type {
	AnalysisCoverage,
	AnalysisErrorCode,
	AnalysisProvenance,
	AnalysisPurgeReason,
	AnalysisReport,
	AnalysisRunListEntry,
	AnalysisRunMeta,
	AnalysisRunResponse,
	AnalysisRunStatus,
	AnalysisScopeSession,
	AnalysisSessionExclusion,
} from "../../../../shared/analysis-report.js";
import type { Actor, InstanceModeName } from "../../../auth/actor.js";
import { getDb } from "../../../db/client.js";
import {
	aiAnalysisQuota,
	aiAnalysisRunSessions,
	aiAnalysisRuns,
	analysisWorklogEdits,
	analysisWorklogZones,
	sessions,
} from "../../../db/schema/index.js";
import { executeRows } from "../../../db/sql-helpers.js";
import { withTransaction } from "../../../db/with-transaction.js";
import { canReadSession } from "../../authorization.js";
import { summaryLeaseSeconds } from "../session-summary/service-limits.js";
import { registerConsentWithdrawalHook, validConsentCondition } from "./consent.js";
import { type ZoneRow, todayAndYesterday } from "./day-window.js";

export const ANALYSIS_DAILY_RUN_LIMIT = 20;
export const ANALYSIS_MAX_ATTEMPTS = 2;
export const ANALYSIS_LIST_LIMIT = 100;

export type RunRow = typeof aiAnalysisRuns.$inferSelect;

// ── subjects and viewers ────────────────────────────────────────────────────

/** Who the one-run slot and the day quota belong to: `user:<id>`, else `key:<id>`, else `local`. */
export function subjectOf(who: { userId: string | null; keyId: string | null }): string {
	if (who.userId) return `user:${who.userId}`;
	if (who.keyId) return `key:${who.keyId}`;
	return "local";
}

/** The cap-day of a run: the UTC date (until the work log's zone history exists, UTC for everyone). */
export function capDateOf(now: Date): string {
	return now.toISOString().slice(0, 10);
}

/**
 * The cap-day of a run for a subject: the date "today" is in their work-log zone (the zone history decides, so a
 * pending change is honoured), and the UTC date for a key or anyone who has never set a zone. Stored on the run and
 * on the quota row, so a release finds the row it took the unit from.
 */
export async function capDateFor(
	subject: string,
	now: Date,
	// biome-ignore lint/suspicious/noExplicitAny: a database or a transaction handle
	db: any = getDb(),
): Promise<string> {
	if (subject.startsWith("key:")) return capDateOf(now);
	const zones = (await db
		.select({
			effectiveFrom: analysisWorklogZones.effectiveFrom,
			timezone: analysisWorklogZones.timezone,
		})
		.from(analysisWorklogZones)
		.where(eq(analysisWorklogZones.subject, subject))) as ZoneRow[];
	return todayAndYesterday(zones, now.getTime())?.today ?? capDateOf(now);
}

export interface RunViewer {
	userId: string | null;
	keyId: string | null;
	role: "admin" | "member" | "none";
	mode: InstanceModeName;
}

export function viewerOf(actor: Actor, keyId: string | null, mode: InstanceModeName): RunViewer {
	return { userId: actor.userId, keyId, role: actor.role ?? "member", mode };
}

/** Who may read or cancel a run (D4): solo everyone; team the requester or an admin. */
export function ownsRun(
	viewer: RunViewer,
	run: { requestedByUserId: string | null; requestedByKeyId: string | null },
): boolean {
	if (viewer.mode === "solo") return true;
	if (viewer.role === "none") return false;
	if (viewer.role === "admin") return true;
	if (run.requestedByUserId !== null) return viewer.userId === run.requestedByUserId;
	return viewer.keyId !== null && viewer.keyId === run.requestedByKeyId;
}

/** `ownsRun` as a SQL condition over `ai_analysis_runs`; a parity test holds the two together. */
export function ownsRunCondition(viewer: RunViewer) {
	if (viewer.mode === "solo" || viewer.role === "admin") return sql`1 = 1`;
	if (viewer.role === "none") return sql`1 = 0`;
	const byUser = viewer.userId
		? sql`${aiAnalysisRuns.requestedByUserId} = ${viewer.userId}`
		: sql`1 = 0`;
	const byKey = viewer.keyId
		? sql`(${aiAnalysisRuns.requestedByUserId} IS NULL AND ${aiAnalysisRuns.requestedByKeyId} = ${viewer.keyId})`
		: sql`1 = 0`;
	return sql`(${byUser} OR ${byKey})`;
}

/** Finished reports a withdrawal for this session would delete: succeeded, not yet purged, linking the session. */
export async function countFinishedReportsFor(sessionId: string): Promise<number> {
	const [row] = await getDb()
		.select({ n: sql<number>`COUNT(*)` })
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.status, "succeeded"),
				isNull(aiAnalysisRuns.purgedAt),
				sql`EXISTS (SELECT 1 FROM ${aiAnalysisRunSessions} WHERE ${aiAnalysisRunSessions.runId} = ${aiAnalysisRuns.id} AND ${aiAnalysisRunSessions.sessionId} = ${sessionId})`,
			),
		);
	return Number(row?.n ?? 0);
}

/** Whether the run is the viewer's own: the run's subject is the viewer's subject (auth off is `local` on both sides). */
function mineOf(viewer: RunViewer, run: Pick<RunRow, "requestedByUserId" | "requestedByKeyId">) {
	if (run.requestedByUserId !== null) return viewer.userId === run.requestedByUserId;
	if (run.requestedByKeyId !== null) return viewer.keyId === run.requestedByKeyId;
	return viewer.userId === null && viewer.keyId === null;
}

// ── create ──────────────────────────────────────────────────────────────────

export type CreateRunResult =
	| { ok: true; id: string }
	| { ok: false; code: "run_in_progress" | "daily_run_limit" | "schedule_conflict" };

/** What makes a run a work-log run (AGEN-166): its date, the zone that date was cut in, its unique key and priority. */
export interface WorklogRunInput {
	date: string;
	timezone: string;
	/** `worklog:<subject>:<date>:<auto|manual>:<n>`, unique: a conflict means another request took that attempt. */
	scheduleKey: string;
	/** 0 is claimed ahead of 1: a person's own request before the scheduler's. */
	priority: 0 | 1;
}

export interface CreateRunInput {
	subject: string;
	requestedByUserId: string | null;
	requestedByKeyId: string | null;
	timeFrom: string;
	timeTo: string;
	scope: AnalysisScopeSession[];
	now?: Date;
	worklog?: WorklogRunInput;
	/** Sessions the run knows it is leaving out (a work log's candidates beyond its cap). */
	excludedSessionIds?: string[];
}

class CreateRefused extends Error {
	constructor(readonly code: "run_in_progress" | "daily_run_limit" | "schedule_conflict") {
		super(code);
	}
}

export async function createRun(input: CreateRunInput): Promise<CreateRunResult> {
	const now = input.now ?? new Date();
	const stamp = now.toISOString();
	const id = crypto.randomUUID();
	try {
		await withTransaction(async (tx) => {
			const capDate = await capDateFor(input.subject, now, tx);
			const inserted = await tx
				.insert(aiAnalysisRuns)
				.values({
					id,
					status: "queued",
					requestedByUserId: input.requestedByUserId,
					requestedByKeyId: input.requestedByKeyId,
					subject: input.subject,
					capDate,
					activeSubject: input.subject,
					timeFrom: input.timeFrom,
					timeTo: input.timeTo,
					createdAt: stamp,
					updatedAt: stamp,
					scopeSessions: input.scope,
					...(input.excludedSessionIds ? { excludedSessionIds: input.excludedSessionIds } : {}),
					...(input.worklog
						? {
								kind: "worklog",
								worklogDate: input.worklog.date,
								worklogTimezone: input.worklog.timezone,
								scheduleKey: input.worklog.scheduleKey,
								priority: input.worklog.priority,
							}
						: {}),
				})
				.onConflictDoNothing()
				.returning({ id: aiAnalysisRuns.id });
			if (inserted.length === 0) {
				// Two unique keys can conflict: the one-active-run slot, or this attempt's schedule key.
				if (input.worklog) {
					const [taken] = await tx
						.select({ id: aiAnalysisRuns.id })
						.from(aiAnalysisRuns)
						.where(eq(aiAnalysisRuns.scheduleKey, input.worklog.scheduleKey))
						.limit(1);
					if (taken) throw new CreateRefused("schedule_conflict");
				}
				throw new CreateRefused("run_in_progress");
			}
			await tx
				.insert(aiAnalysisQuota)
				.values({ subject: input.subject, capDate, used: 0 })
				.onConflictDoNothing();
			const taken = await tx
				.update(aiAnalysisQuota)
				.set({ used: sql`${aiAnalysisQuota.used} + 1` })
				.where(
					and(
						eq(aiAnalysisQuota.subject, input.subject),
						eq(aiAnalysisQuota.capDate, capDate),
						sql`${aiAnalysisQuota.used} < ${ANALYSIS_DAILY_RUN_LIMIT}`,
					),
				)
				.returning({ used: aiAnalysisQuota.used });
			if (taken.length === 0) throw new CreateRefused("daily_run_limit");
			if (input.scope.length > 0) {
				await tx.insert(aiAnalysisRunSessions).values(
					input.scope.map((s) => ({
						runId: id,
						sessionId: s.sessionId,
						ordinal: s.ordinal,
					})),
				);
			}
		});
	} catch (error) {
		if (error instanceof CreateRefused) return { ok: false, code: error.code };
		throw error;
	}
	return { ok: true, id };
}

export interface NoSessionsRunInput {
	subject: string;
	requestedByUserId: string | null;
	date: string;
	timezone: string;
	timeFrom: string;
	timeTo: string;
	/** A manual attempt names its own key, so it counts toward the date's attempt allowance. */
	scheduleKey?: string;
	now?: Date;
}

/**
 * A work-log date with nothing to log (AGEN-166, W5): one terminal succeeded row that holds no slot, takes no quota
 * unit and reserves no spend. The key makes it once per date; false means another replica wrote it first.
 */
export async function createNoSessionsRun(input: NoSessionsRunInput): Promise<boolean> {
	const stamp = (input.now ?? new Date()).toISOString();
	const inserted = await getDb()
		.insert(aiAnalysisRuns)
		.values({
			id: crypto.randomUUID(),
			status: "succeeded",
			requestedByUserId: input.requestedByUserId,
			requestedByKeyId: null,
			subject: input.subject,
			capDate: capDateOf(input.now ?? new Date()),
			activeSubject: null,
			quotaReleased: true,
			timeFrom: input.timeFrom,
			timeTo: input.timeTo,
			createdAt: stamp,
			updatedAt: stamp,
			startedAt: stamp,
			completedAt: stamp,
			scopeSessions: [],
			kind: "worklog",
			worklogDate: input.date,
			worklogTimezone: input.timezone,
			noSessions: true,
			scheduleKey: input.scheduleKey ?? `worklog:${input.subject}:${input.date}:none`,
			priority: 1,
		})
		.onConflictDoNothing()
		.returning({ id: aiAnalysisRuns.id });
	return inserted.length > 0;
}

// ── ending a run ────────────────────────────────────────────────────────────

/** The state a run is being ended from; each ending path names its own (D12). */
export type EndGuard =
	| { from: "queued" }
	| { from: "running"; leaseToken: string }
	| { from: "running"; leaseExpiredBefore: string }
	| { from: "running"; atBoot: true };

export interface EndRunOptions {
	status: Extract<AnalysisRunStatus, "succeeded" | "failed" | "cancelled">;
	code?: AnalysisErrorCode | null;
	guard: EndGuard;
	now?: Date;
	/** Columns written with the ending (report, coverage, provenance, usage). */
	patch?: Partial<typeof aiAnalysisRuns.$inferInsert>;
}

function guardCondition(runId: string, guard: EndGuard) {
	const base = eq(aiAnalysisRuns.id, runId);
	if (guard.from === "queued") return and(base, eq(aiAnalysisRuns.status, "queued"));
	const running = and(base, eq(aiAnalysisRuns.status, "running"));
	if ("leaseToken" in guard) return and(running, eq(aiAnalysisRuns.leaseToken, guard.leaseToken));
	if ("leaseExpiredBefore" in guard) {
		return and(running, lt(aiAnalysisRuns.leaseExpiresAt, guard.leaseExpiredBefore));
	}
	return running;
}

/**
 * Ends a run: the guarded update, then (same transaction) the quota unit goes back unless the run reserved
 * spend. Returns false when the guard matched nothing: another path already ended it.
 */
export async function endRun(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	runId: string,
	options: EndRunOptions,
): Promise<boolean> {
	const stamp = (options.now ?? new Date()).toISOString();
	const ended = await tx
		.update(aiAnalysisRuns)
		.set({
			...(options.patch ?? {}),
			status: options.status,
			lastErrorCode: options.code ?? null,
			completedAt: stamp,
			updatedAt: stamp,
			activeSubject: null,
			leaseToken: null,
			leaseExpiresAt: null,
		})
		.where(guardCondition(runId, options.guard))
		.returning({
			subject: aiAnalysisRuns.subject,
			capDate: aiAnalysisRuns.capDate,
			spendReserved: aiAnalysisRuns.spendReserved,
			quotaReleased: aiAnalysisRuns.quotaReleased,
		});
	const row = ended[0];
	if (!row) return false;
	if (!row.spendReserved && !row.quotaReleased) {
		await tx
			.update(aiAnalysisQuota)
			.set({ used: sql`${aiAnalysisQuota.used} - 1` })
			.where(
				and(
					eq(aiAnalysisQuota.subject, row.subject),
					eq(aiAnalysisQuota.capDate, row.capDate),
					sql`${aiAnalysisQuota.used} > 0`,
				),
			);
		await tx
			.update(aiAnalysisRuns)
			.set({ quotaReleased: true })
			.where(eq(aiAnalysisRuns.id, runId));
	}
	return true;
}

/** `endRun` in its own transaction, for the paths that have no other write to make. */
export async function endRunAlone(runId: string, options: EndRunOptions): Promise<boolean> {
	return withTransaction((tx) => endRun(tx, runId, options));
}

/** Cancel (D12 path 5): a queued run only. */
export async function cancelQueuedRun(runId: string): Promise<boolean> {
	return endRunAlone(runId, { status: "cancelled", guard: { from: "queued" } });
}

// ── claim, lease, requeue ───────────────────────────────────────────────────

export interface ClaimedRun {
	row: RunRow;
	leaseToken: string;
}

/** Takes the oldest queued run, a person's own request (priority 0) ahead of the scheduler's. Two claimers can read the same candidate; the status guard lets one win. */
export async function claimNextRun(
	leaseSeconds: number,
	now = new Date(),
): Promise<ClaimedRun | null> {
	const [candidate] = await getDb()
		.select({ id: aiAnalysisRuns.id })
		.from(aiAnalysisRuns)
		.where(eq(aiAnalysisRuns.status, "queued"))
		.orderBy(asc(aiAnalysisRuns.priority), asc(aiAnalysisRuns.createdAt), asc(aiAnalysisRuns.id))
		.limit(1);
	if (!candidate) return null;
	const leaseToken = crypto.randomUUID();
	const stamp = now.toISOString();
	const claimed = await getDb()
		.update(aiAnalysisRuns)
		.set({
			status: "running",
			leaseToken,
			leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
			attemptCount: sql`${aiAnalysisRuns.attemptCount} + 1`,
			startedAt: sql`COALESCE(${aiAnalysisRuns.startedAt}, ${stamp})`,
			updatedAt: stamp,
		})
		.where(and(eq(aiAnalysisRuns.id, candidate.id), eq(aiAnalysisRuns.status, "queued")))
		.returning();
	const row = claimed[0];
	return row ? { row: row as RunRow, leaseToken } : null;
}

/** Renews the lease; false means the run was taken away (stale token, ended, reclaimed). */
export async function renewLease(
	runId: string,
	leaseToken: string,
	leaseSeconds: number,
	now = new Date(),
): Promise<boolean> {
	const renewed = await getDb()
		.update(aiAnalysisRuns)
		.set({ leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString() })
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.status, "running"),
				eq(aiAnalysisRuns.leaseToken, leaseToken),
			),
		)
		.returning({ id: aiAnalysisRuns.id });
	return renewed.length > 0;
}

/**
 * The last renewal before a model call: the same guarded lease update, which also requires valid consent for every
 * linked session that still exists, in the one statement. A session whose owner changed or whose consent was
 * withdrawn after the earlier checks therefore stops the call from being sent.
 */
export async function renewLeaseIfConsented(
	runId: string,
	leaseToken: string,
	leaseSeconds: number,
	now = new Date(),
): Promise<"ok" | "lost" | "consent_lost"> {
	const renewed = await getDb()
		.update(aiAnalysisRuns)
		.set({ leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString() })
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.status, "running"),
				eq(aiAnalysisRuns.leaseToken, leaseToken),
				sql`NOT EXISTS (SELECT 1 FROM ${aiAnalysisRunSessions} WHERE ${aiAnalysisRunSessions.runId} = ${aiAnalysisRuns.id} AND EXISTS (SELECT 1 FROM ${sessions} WHERE ${sessions.sessionId} = ${aiAnalysisRunSessions.sessionId}) AND NOT ${validConsentCondition(aiAnalysisRunSessions.sessionId, aiAnalysisRuns.createdAt)})`,
			),
		)
		.returning({ id: aiAnalysisRuns.id });
	if (renewed.length > 0) return "ok";
	const [still] = await getDb()
		.select({ id: aiAnalysisRuns.id })
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.status, "running"),
				eq(aiAnalysisRuns.leaseToken, leaseToken),
			),
		)
		.limit(1);
	return still ? "consent_lost" : "lost";
}

/** Does this run read this session? */
export async function runIncludes(runId: string, sessionId: string): Promise<boolean> {
	const [row] = await getDb()
		.select({ id: aiAnalysisRunSessions.runId })
		.from(aiAnalysisRunSessions)
		.where(
			and(eq(aiAnalysisRunSessions.runId, runId), eq(aiAnalysisRunSessions.sessionId, sessionId)),
		)
		.limit(1);
	return row !== undefined;
}

/** Records that the run reserved spend, so its quota unit stays used. Guarded by the lease token. */
export async function markSpendReserved(runId: string, leaseToken: string): Promise<boolean> {
	const marked = await getDb()
		.update(aiAnalysisRuns)
		.set({ spendReserved: true })
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.status, "running"),
				eq(aiAnalysisRuns.leaseToken, leaseToken),
			),
		)
		.returning({ id: aiAnalysisRuns.id });
	return marked.length > 0;
}

/** Puts a running run back in the queue (a busy scan). `giveBackAttempt` returns the attempt it took. */
export async function requeueRun(
	runId: string,
	leaseToken: string,
	giveBackAttempt: boolean,
	now = new Date(),
): Promise<boolean> {
	const requeued = await getDb()
		.update(aiAnalysisRuns)
		.set({
			status: "queued",
			leaseToken: null,
			leaseExpiresAt: null,
			attemptCount: giveBackAttempt
				? sql`CASE WHEN ${aiAnalysisRuns.attemptCount} > 0 THEN ${aiAnalysisRuns.attemptCount} - 1 ELSE 0 END`
				: aiAnalysisRuns.attemptCount,
			updatedAt: now.toISOString(),
		})
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.status, "running"),
				eq(aiAnalysisRuns.leaseToken, leaseToken),
			),
		)
		.returning({ id: aiAnalysisRuns.id });
	return requeued.length > 0;
}

/**
 * Lease reclaim (D12 path 2): a running run whose lease expired goes back to the queue, or, at the attempt
 * cap, ends `interrupted`. Returns how many it touched.
 */
export async function reclaimExpiredRuns(now = new Date()): Promise<number> {
	const stamp = now.toISOString();
	const expired = await getDb()
		.select({ id: aiAnalysisRuns.id, attempts: aiAnalysisRuns.attemptCount })
		.from(aiAnalysisRuns)
		.where(and(eq(aiAnalysisRuns.status, "running"), lt(aiAnalysisRuns.leaseExpiresAt, stamp)))
		.limit(50);
	let touched = 0;
	for (const run of expired) {
		if (run.attempts >= ANALYSIS_MAX_ATTEMPTS) {
			if (
				await endRunAlone(run.id, {
					status: "failed",
					code: "interrupted",
					guard: { from: "running", leaseExpiredBefore: stamp },
					now,
				})
			)
				touched++;
			continue;
		}
		const back = await getDb()
			.update(aiAnalysisRuns)
			.set({ status: "queued", leaseToken: null, leaseExpiresAt: null, updatedAt: stamp })
			.where(
				and(
					eq(aiAnalysisRuns.id, run.id),
					eq(aiAnalysisRuns.status, "running"),
					lt(aiAnalysisRuns.leaseExpiresAt, stamp),
				),
			)
			.returning({ id: aiAnalysisRuns.id });
		if (back.length > 0) touched++;
	}
	return touched;
}

/** Boot recovery (D12 path 3): every run still `running` belongs to a process that is gone. */
export async function recoverInterruptedAnalysisRuns(now = new Date()): Promise<number> {
	const running = await getDb()
		.select({ id: aiAnalysisRuns.id })
		.from(aiAnalysisRuns)
		.where(eq(aiAnalysisRuns.status, "running"));
	let ended = 0;
	for (const run of running) {
		if (
			await endRunAlone(run.id, {
				status: "failed",
				code: "interrupted",
				guard: { from: "running", atBoot: true },
				now,
			})
		)
			ended++;
	}
	return ended;
}

// ── the executor's writes ───────────────────────────────────────────────────

export interface RunOutcomeData {
	report: AnalysisReport;
	coverage: AnalysisCoverage;
	provenance: AnalysisProvenance;
	excludedSessionIds: string[];
	scope: AnalysisScopeSession[];
	promptVersion: string;
	providerKind: string;
	providerModel: string;
	inputTokens: number;
	outputTokens: number;
	costCents: number;
}

export interface LinkOutcome {
	sessionId: string;
	included: boolean;
	exclusion: AnalysisSessionExclusion | null;
}

async function writeLinkOutcomes(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	runId: string,
	links: readonly LinkOutcome[],
) {
	for (const link of links) {
		await tx
			.update(aiAnalysisRunSessions)
			.set({ included: link.included, exclusion: link.exclusion })
			.where(
				and(
					eq(aiAnalysisRunSessions.runId, runId),
					eq(aiAnalysisRunSessions.sessionId, link.sessionId),
				),
			);
	}
}

/** Any link row whose session no longer has valid consent for this run (D5, D6). */
export async function consentLost(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	runId: string,
	onlyIncluded = false,
	onlyExisting = false,
): Promise<boolean> {
	const lost = await tx
		.select({ sessionId: aiAnalysisRunSessions.sessionId })
		.from(aiAnalysisRunSessions)
		.innerJoin(aiAnalysisRuns, eq(aiAnalysisRuns.id, aiAnalysisRunSessions.runId))
		.where(
			and(
				eq(aiAnalysisRunSessions.runId, runId),
				onlyIncluded ? eq(aiAnalysisRunSessions.included, true) : sql`1 = 1`,
				onlyExisting
					? sql`EXISTS (SELECT 1 FROM ${sessions} WHERE ${sessions.sessionId} = ${aiAnalysisRunSessions.sessionId})`
					: sql`1 = 1`,
				sql`NOT ${validConsentCondition(aiAnalysisRunSessions.sessionId, aiAnalysisRuns.createdAt)}`,
			),
		)
		.limit(1);
	return lost.length > 0;
}

/**
 * The success write: in one transaction, under the lease token, checks consent for every linked session.
 * A session that lost it means the run is stored purged (failed, `consent_missing`), never as a report.
 */
export async function completeRun(
	runId: string,
	leaseToken: string,
	data: RunOutcomeData,
	links: readonly LinkOutcome[],
	now = new Date(),
): Promise<"succeeded" | "purged" | "lost"> {
	try {
		return await completeRunInTx(runId, leaseToken, data, links, now);
	} catch (error) {
		if (error instanceof LeaseLost) return "lost";
		throw error;
	}
}

class LeaseLost extends Error {}

async function completeRunInTx(
	runId: string,
	leaseToken: string,
	data: RunOutcomeData,
	links: readonly LinkOutcome[],
	now: Date,
): Promise<"succeeded" | "purged"> {
	return withTransaction(async (tx) => {
		const stamp = now.toISOString();
		await writeLinkOutcomes(tx, runId, links);
		if (await consentLost(tx, runId, true)) {
			const ended = await endRun(tx, runId, {
				status: "failed",
				code: "consent_missing",
				guard: { from: "running", leaseToken },
				now,
				patch: { purgedReason: "consent_missing", purgedAt: stamp },
			});
			if (!ended) throw new LeaseLost();
			return "purged" as const;
		}
		const ended = await endRun(tx, runId, {
			status: "succeeded",
			guard: { from: "running", leaseToken },
			now,
			patch: {
				report: data.report,
				coverage: data.coverage,
				provenance: data.provenance,
				excludedSessionIds: data.excludedSessionIds,
				scopeSessions: data.scope,
				promptVersion: data.promptVersion,
				providerKind: data.providerKind,
				providerModel: data.providerModel,
				inputTokens: data.inputTokens,
				outputTokens: data.outputTokens,
				costCents: data.costCents,
			},
		});
		if (!ended) throw new LeaseLost();
		return "succeeded" as const;
	});
}

/** The failure write: under the lease token, with the cost that was charged. */
export async function failRun(
	runId: string,
	leaseToken: string,
	code: AnalysisErrorCode,
	extra: { costCents?: number; links?: readonly LinkOutcome[]; excludedSessionIds?: string[] } = {},
	now = new Date(),
): Promise<boolean> {
	return withTransaction(async (tx) => {
		const ended = await endRun(tx, runId, {
			status: "failed",
			code,
			guard: { from: "running", leaseToken },
			now,
			patch: {
				...(extra.costCents === undefined ? {} : { costCents: extra.costCents }),
				...(extra.excludedSessionIds ? { excludedSessionIds: extra.excludedSessionIds } : {}),
			},
		});
		if (ended && extra.links) await writeLinkOutcomes(tx, runId, extra.links);
		return ended;
	});
}

// ── withdrawal ──────────────────────────────────────────────────────────────

const RUNS_PER_WITHDRAWAL = 500;

/** D6, inside the withdrawal's transaction: cancel queued runs, fail running ones, purge finished ones. */
async function onConsentWithdrawn(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	sessionId: string,
): Promise<void> {
	const now = new Date();
	// Every run that names the session, in bounded batches by id (no cap: a session in thousands of day logs
	// loses all of them), each ended through `endRun` so its slot and quota unit come back.
	let after = "";
	for (;;) {
		const named = await tx
			.select({
				id: aiAnalysisRuns.id,
				status: aiAnalysisRuns.status,
				leaseToken: aiAnalysisRuns.leaseToken,
				purgedAt: aiAnalysisRuns.purgedAt,
			})
			.from(aiAnalysisRunSessions)
			.innerJoin(aiAnalysisRuns, eq(aiAnalysisRuns.id, aiAnalysisRunSessions.runId))
			.where(and(eq(aiAnalysisRunSessions.sessionId, sessionId), gt(aiAnalysisRuns.id, after)))
			.orderBy(asc(aiAnalysisRuns.id))
			.limit(RUNS_PER_WITHDRAWAL);
		if (named.length === 0) return;
		await settleWithdrawnBatch(tx, named, now);
		after = (named as Array<{ id: string }>).at(-1)?.id ?? after;
		if (named.length < RUNS_PER_WITHDRAWAL) return;
	}
}

async function settleWithdrawnBatch(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	named: unknown,
	now: Date,
): Promise<void> {
	for (const run of named as Array<{
		id: string;
		status: string;
		leaseToken: string | null;
		purgedAt: string | null;
	}>) {
		// The status above was read a moment ago. On Postgres a success write can commit in between, so a
		// guarded end that matches nothing means the run moved on: purge it if it is finished now (purging is a
		// no-op for a run that isn't terminal).
		if (run.status === "queued") {
			const ended = await endRun(tx, run.id, {
				status: "cancelled",
				code: "consent_withdrawn",
				guard: { from: "queued" },
				now,
			});
			if (!ended) await purgeRunInTx(tx, run.id, "consent_withdrawn", now);
		} else if (run.status === "running" && run.leaseToken !== null) {
			const ended = await endRun(tx, run.id, {
				status: "failed",
				code: "consent_withdrawn",
				guard: { from: "running", leaseToken: run.leaseToken },
				now,
			});
			if (!ended) await purgeRunInTx(tx, run.id, "consent_withdrawn", now);
		} else if (run.purgedAt === null) {
			await purgeRunInTx(tx, run.id, "consent_withdrawn", now);
		}
	}
}

/**
 * Removes a finished run's content: report, provenance, coverage and any saved work-log edits go, the scope
 * shrinks to ids.
 */
export async function purgeRunInTx(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	runId: string,
	reason: AnalysisPurgeReason,
	now = new Date(),
): Promise<boolean> {
	const links = await tx
		.select({ sessionId: aiAnalysisRunSessions.sessionId, ordinal: aiAnalysisRunSessions.ordinal })
		.from(aiAnalysisRunSessions)
		.where(eq(aiAnalysisRunSessions.runId, runId));
	const idsOnly: AnalysisScopeSession[] = (
		links as Array<{ sessionId: string; ordinal: number }>
	).map((l) => ({
		sessionId: l.sessionId,
		ordinal: l.ordinal,
		label: "",
		agentType: "",
		machine: null,
		projectId: null,
	}));
	const stamp = now.toISOString();
	const purged = await tx
		.update(aiAnalysisRuns)
		.set({
			report: null,
			provenance: null,
			coverage: null,
			scopeSessions: idsOnly,
			excludedSessionIds: null,
			purgedReason: reason,
			purgedAt: stamp,
			updatedAt: stamp,
		})
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				isNull(aiAnalysisRuns.purgedAt),
				inArray(aiAnalysisRuns.status, ["succeeded", "failed", "cancelled"]),
			),
		)
		.returning({ id: aiAnalysisRuns.id });
	if (purged.length === 0) return false;
	// After the update, which holds the run's row lock: a save that got there first has committed by now.
	await tx.delete(analysisWorklogEdits).where(eq(analysisWorklogEdits.runId, runId));
	return true;
}

registerConsentWithdrawalHook(onConsentWithdrawn);

// ── reads and the one view builder ──────────────────────────────────────────

/** A run is hidden while any linked session lacks valid consent for it (D6). */
export const hiddenExpression = sql<boolean>`EXISTS (SELECT 1 FROM ${aiAnalysisRunSessions} WHERE ${aiAnalysisRunSessions.runId} = ${aiAnalysisRuns.id} AND NOT ${validConsentCondition(aiAnalysisRunSessions.sessionId, aiAnalysisRuns.createdAt)})`;

export async function getRunRow(runId: string): Promise<RunRow | null> {
	const [row] = await getDb()
		.select()
		.from(aiAnalysisRuns)
		.where(eq(aiAnalysisRuns.id, runId))
		.limit(1);
	return (row as RunRow | undefined) ?? null;
}

export async function listLinks(runId: string) {
	return getDb()
		.select()
		.from(aiAnalysisRunSessions)
		.where(eq(aiAnalysisRunSessions.runId, runId))
		.orderBy(asc(aiAnalysisRunSessions.ordinal));
}

/** The owners of these sessions (a missing session is absent from the map). */
export async function ownersOf(
	ids: readonly string[],
	// biome-ignore lint/suspicious/noExplicitAny: a database or a transaction handle
	db: any = getDb(),
): Promise<Map<string, string | null>> {
	const out = new Map<string, string | null>();
	for (let i = 0; i < ids.length; i += 500) {
		const rows = await db
			.select({ sessionId: sessions.sessionId, ownerUserId: sessions.ownerUserId })
			.from(sessions)
			.where(inArray(sessions.sessionId, ids.slice(i, i + 500)));
		for (const row of rows) out.set(row.sessionId, row.ownerUserId ?? null);
	}
	return out;
}

function viewerActor(viewer: RunViewer): Actor {
	return { userId: viewer.userId, label: "user", role: viewer.role, mode: viewer.mode };
}

function mayReadAll(viewer: RunViewer, ids: readonly string[], owners: Map<string, string | null>) {
	const actor = viewerActor(viewer);
	return ids.every(
		(id) => owners.has(id) && canReadSession(actor, { ownerUserId: owners.get(id) ?? null }),
	);
}

/**
 * The one rule for whether a finished run's content may be shown to a viewer: purged, hidden (a linked session
 * lost consent, or the viewer's current role can't read one), or shown. Ownership (`ownsRun`) is a separate,
 * earlier question: a run that isn't the viewer's is absent, not hidden.
 */
export function runVisibility(
	run: { purgedAt: unknown; hidden: boolean; sessionIds: readonly string[] },
	viewer: RunViewer,
	owners: Map<string, string | null>,
): "run" | "hidden" | "purged" {
	if (run.purgedAt !== null) return "purged";
	if (run.hidden || !mayReadAll(viewer, run.sessionIds, owners)) return "hidden";
	return "run";
}

function tombstone(row: RunRow, viewer: RunViewer, state: "hidden" | "purged") {
	return {
		kind: "tombstone" as const,
		id: row.id,
		status: row.status as AnalysisRunStatus,
		createdAt: row.createdAt,
		completedAt: row.completedAt,
		mine: mineOf(viewer, row),
		state,
		purgedReason: (row.purgedReason as AnalysisPurgeReason | null) ?? null,
	};
}

/**
 * The only producer of what a viewer may see of a run. `null` means the viewer doesn't own it (404).
 * Hidden or purged runs, and runs over sessions the viewer's current role can't read, are tombstones.
 */
export async function buildRunView(
	row: RunRow,
	viewer: RunViewer,
	hidden: boolean,
): Promise<AnalysisRunResponse | null> {
	if (!ownsRun(viewer, row)) return null;
	const scope = (row.scopeSessions ?? []) as AnalysisScopeSession[];
	const ids = scope.map((s) => s.sessionId);
	const owners =
		row.purgedAt === null && !hidden ? await ownersOf(ids) : new Map<string, string | null>();
	const visibility = runVisibility(
		{ purgedAt: row.purgedAt, hidden, sessionIds: ids },
		viewer,
		owners,
	);
	if (visibility !== "run") return tombstone(row, viewer, visibility);
	return {
		kind: "run",
		id: row.id,
		status: row.status as AnalysisRunStatus,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		completedAt: row.completedAt,
		requestedByUserId: row.requestedByUserId,
		mine: mineOf(viewer, row),
		timeFrom: row.timeFrom,
		timeTo: row.timeTo,
		attemptCount: row.attemptCount,
		stopsAfterSeconds: summaryLeaseSeconds(),
		errorCode: row.lastErrorCode,
		scope,
		excludedSessionIds: (row.excludedSessionIds ?? []) as string[],
		coverage: (row.coverage ?? null) as AnalysisCoverage | null,
		report: (row.report ?? null) as AnalysisReport | null,
		provenance: (row.provenance ?? null) as AnalysisProvenance | null,
	};
}

export async function readHidden(runId: string): Promise<boolean> {
	const rows = await executeRows<{ hidden: unknown }>(
		getDb(),
		sql`SELECT ${hiddenExpression} AS hidden FROM ${aiAnalysisRuns} WHERE ${aiAnalysisRuns.id} = ${runId}`,
	);
	const value = rows[0]?.hidden;
	return value === true || value === 1 || value === "1" || value === "t";
}

/** One run for a viewer: the view, a tombstone, or null (not theirs, or absent). */
export async function getRunForViewer(
	runId: string,
	viewer: RunViewer,
): Promise<AnalysisRunResponse | null> {
	const row = await getRunRow(runId);
	if (!row || !ownsRun(viewer, row)) return null;
	return buildRunView(row, viewer, await readHidden(runId));
}

/** `view=meta`: counts and codes by session id, never text, names or machines (D17). */
export async function getRunMetaForViewer(
	runId: string,
	viewer: RunViewer,
): Promise<AnalysisRunMeta | { tombstone: true } | null> {
	const view = await getRunForViewer(runId, viewer);
	if (!view) return null;
	if (view.kind === "tombstone") return { tombstone: true };
	const row = await getRunRow(runId);
	if (!row) return null;
	const links = await listLinks(runId);
	const coverage = (row.coverage ?? null) as AnalysisCoverage | null;
	const bySession = new Map((coverage?.sessions ?? []).map((s) => [s.sessionId, s] as const));
	return {
		kind: "meta",
		id: row.id,
		status: row.status as AnalysisRunStatus,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		completedAt: row.completedAt,
		timeFrom: row.timeFrom,
		timeTo: row.timeTo,
		errorCode: row.lastErrorCode,
		costCents: row.costCents,
		runKind: row.kind === "worklog" ? "worklog" : "report",
		worklogDate: row.worklogDate ?? null,
		noSessions: row.noSessions === true,
		sessions: links.map((l) => {
			const c = bySession.get(l.sessionId);
			return {
				sessionId: l.sessionId,
				included: l.included ?? null,
				exclusion: (l.exclusion as AnalysisSessionExclusion | null) ?? null,
				keyEventsUsed: c ? c.keyEventsUsed : null,
				actionsUsed: c ? c.actionsUsed : null,
			};
		}),
	};
}

/** The viewer's runs, newest first; small columns only (no report, provenance or coverage). */
export async function listRunsForViewer(
	viewer: RunViewer,
	limit = ANALYSIS_LIST_LIMIT,
	kind: "report" | "worklog" = "report",
): Promise<AnalysisRunListEntry[]> {
	const capped = Math.max(1, Math.min(limit, ANALYSIS_LIST_LIMIT));
	const rows = await executeRows<Record<string, unknown>>(
		getDb(),
		sql`SELECT ${aiAnalysisRuns.id} AS id, ${aiAnalysisRuns.status} AS status, ${aiAnalysisRuns.createdAt} AS created_at, ${aiAnalysisRuns.completedAt} AS completed_at, ${aiAnalysisRuns.requestedByUserId} AS requested_by_user_id, ${aiAnalysisRuns.requestedByKeyId} AS requested_by_key_id, ${aiAnalysisRuns.timeFrom} AS time_from, ${aiAnalysisRuns.timeTo} AS time_to, ${aiAnalysisRuns.lastErrorCode} AS last_error_code, ${aiAnalysisRuns.purgedReason} AS purged_reason, ${aiAnalysisRuns.purgedAt} AS purged_at, ${aiAnalysisRuns.worklogDate} AS worklog_date, ${aiAnalysisRuns.noSessions} AS no_sessions, ${hiddenExpression} AS hidden FROM ${aiAnalysisRuns} WHERE ${aiAnalysisRuns.kind} = ${kind} AND ${ownsRunCondition(viewer)} ORDER BY ${aiAnalysisRuns.createdAt} DESC, ${aiAnalysisRuns.id} DESC LIMIT ${capped}`,
	);
	if (rows.length === 0) return [];
	const ids = rows.map((r) => String(r.id));
	const links = await getDb()
		.select({ runId: aiAnalysisRunSessions.runId, sessionId: aiAnalysisRunSessions.sessionId })
		.from(aiAnalysisRunSessions)
		.where(inArray(aiAnalysisRunSessions.runId, ids));
	const sessionsOfRun = new Map<string, string[]>();
	for (const link of links) {
		const list = sessionsOfRun.get(link.runId) ?? [];
		list.push(link.sessionId);
		sessionsOfRun.set(link.runId, list);
	}
	const owners = await ownersOf([...new Set(links.map((l) => l.sessionId))]);
	return rows.map((r): AnalysisRunListEntry => {
		const base = {
			id: String(r.id),
			status: String(r.status) as AnalysisRunStatus,
			createdAt: String(r.created_at),
			completedAt: r.completed_at === null ? null : String(r.completed_at),
		};
		const owner = {
			requestedByUserId: r.requested_by_user_id === null ? null : String(r.requested_by_user_id),
			requestedByKeyId: r.requested_by_key_id === null ? null : String(r.requested_by_key_id),
		};
		const mine = mineOf(viewer, owner);
		const hidden = r.hidden === true || r.hidden === 1 || r.hidden === "1" || r.hidden === "t";
		const named = sessionsOfRun.get(base.id) ?? [];
		const visibility = runVisibility(
			{ purgedAt: r.purged_at, hidden, sessionIds: named },
			viewer,
			owners,
		);
		if (visibility !== "run") {
			return {
				kind: "tombstone",
				...base,
				mine,
				state: visibility,
				purgedReason:
					visibility === "purged"
						? ((r.purged_reason as AnalysisPurgeReason | null) ?? null)
						: null,
			};
		}
		return {
			kind: "run",
			...base,
			requestedByUserId: owner.requestedByUserId,
			mine,
			timeFrom: String(r.time_from),
			timeTo: String(r.time_to),
			errorCode: r.last_error_code === null ? null : String(r.last_error_code),
			sessionCount: named.length,
			runKind: kind,
			worklogDate: r.worklog_date === null ? null : String(r.worklog_date),
			noSessions:
				r.no_sessions === true ||
				r.no_sessions === 1 ||
				r.no_sessions === "1" ||
				r.no_sessions === "t",
		};
	});
}

// Re-exported for the executor and routes that name the column helpers.
export { desc, isNotNull, or };
