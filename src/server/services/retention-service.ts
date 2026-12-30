/**
 * Event retention (AGEN-24).
 *
 * Deletes rows from `events` older than the operator-configured
 * `eventsRetentionDays` setting, in bounded batches, on a periodic timer.
 *
 * ## Data-safety rule (binding)
 *
 * Retention is OFF unless the operator explicitly sets `eventsRetentionDays`
 * to a positive integer via Settings (PUT /api/v1/settings). Unset, `0`,
 * negative, or non-numeric values all mean "disabled" — no row is ever
 * deleted. This is deliberate: the setting predates this enforcement (it has
 * existed since before AGEN-24 with no enforcement behind it), so an
 * existing install upgrading to this release must not suddenly start losing
 * data because a UI placeholder value looked like a configured default.
 *
 * ## What is deleted, what is kept
 *
 *  - Deleted: `events` rows with `created_at` older than the cutoff
 *    (`now - eventsRetentionDays days`), in batches of `BATCH_SIZE`.
 *  - Never touched: the `sessions` row itself, and everything denormalized
 *    onto it (status, isWorking, current_task, plan_summary, and
 *    `metadata.permissionWait`). Session state is read from the `sessions`
 *    row, not reconstructed by scanning `events` — see
 *    applyPermissionWaitTransition in event-processor.ts — so purging old
 *    event rows never affects a session's current state or an outstanding
 *    permission-wait.
 *  - No per-session floor: unlike a session delete (which is an explicit
 *    operator action), a retention pass does not keep the "latest N events"
 *    for an old-but-still-open session. The operator picked a day count;
 *    every event older than that cutoff is fair game, active session or
 *    not. This keeps the implementation simple and the behavior easy to
 *    reason about: "days" means days, not "days, unless the session is
 *    still open."
 *
 * Deleting from `events` fires the existing SQLite triggers
 * (`trg_events_ad_fts`, `trg_events_ad_embeddings`) so `search_events_fts`
 * and `event_embeddings` stay consistent automatically — see
 * db/client.ts's FTS/embeddings bootstrap. Postgres has no shadow FTS index
 * to keep in sync (ILIKE backend queries `events` directly).
 *
 * ## Concurrency
 *
 * SQLite: this deployment is documented single-replica (see CLAUDE.md), and
 * each batch is a single independent `DELETE` statement (no wrapping
 * transaction), so a pass never holds the one SQLite writer connection for
 * longer than one batch — ingest writes interleave between batches.
 *
 * Postgres (multi-replica capable): EACH BATCH runs inside its own short
 * transaction, re-acquiring `pg_try_advisory_xact_lock` every time (percy
 * review, TB10 item 4 — a single transaction spanning the whole pass has a
 * fatter p99 tail and denies autovacuum incremental reclaim of the rows we
 * just freed). The lock is non-blocking and auto-released at each batch's
 * commit/rollback — no dedicated connection or explicit unlock needed
 * (contrast with the migration boot lock in db/client.ts, which is
 * session-scoped and does need one). If the lock isn't acquired for a
 * batch — another replica already holds it, whether that's before the
 * first batch or partway through the pass — the pass stops immediately and
 * is reported as skipped (`skippedReason: "lock_held_elsewhere"`); any
 * batches already committed before that point stay deleted. The next
 * scheduled tick tries again. Row-level DELETE locks don't contend with
 * concurrent INSERTs on unrelated rows, so ingest is not blocked while a
 * batch's transaction is open.
 */
import {
	type SQL,
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { DELIVERY_RECEIPT_RETENTION_MS } from "../../shared/late-arrival.js";
import { config } from "../config.js";
import { getDb, getSqlite } from "../db/client.js";
import {
	events,
	aiSessionSummaries,
	apiKeys,
	managedDeliveryReceipts,
	pairingCodes,
	sessionUsageRuns,
	settings,
} from "../db/schema/index.js";
import { withTransaction } from "../db/with-transaction.js";
import {
	pruneAnalysisQuota,
	pruneAnalysisRuns,
	pruneWorklogRows,
	purgeHiddenRuns,
} from "./ai/analysis/runs-retention.js";
import { summaryLeaseSeconds } from "./ai/session-summary/service-limits.js";
import { deleteClosedApprovals } from "./codex-approvals.js";
import { pruneForkToolCalls } from "./fork-tool-detail.js";
import { deleteRevokedDevices } from "./mobile-devices-service.js";
import { enforceUiLayoutOptOut } from "./telemetry.js";
import { pruneUiLayoutReports } from "./ui-layout-reports.js";
import { toDbTimestamp } from "./util/db-time.js";

export const EVENTS_RETENTION_DAYS_KEY = "eventsRetentionDays";

// percy review (TB10 item 3): 5,000 rows/batch held the event loop
// 148–202ms per batch on SQLite (a single DELETE with a 5,000-row IN list
// is not cheap). 1,000 rows/batch keeps each batch's event-loop hold well
// under the range that would delay ingest-handling ticks, at the cost of
// more (smaller) round trips.
const DEFAULT_BATCH_SIZE = 1_000;
// Mutable so tests can force multiple small batches without waiting to
// insert 1,000+ rows. Production code never calls the setter.
let batchSize = DEFAULT_BATCH_SIZE;

/** Override the batch size — test-only. Pass null to restore the default. */
export function _setRetentionBatchSizeForTest(size: number | null): void {
	batchSize = size ?? DEFAULT_BATCH_SIZE;
}

// Safety cap: MAX_BATCHES_PER_PASS x DEFAULT_BATCH_SIZE = 1,000,000 rows per
// pass at the production batch size — unchanged from before the TB10
// retune (1,000 x 1,000 now, was 200 x 5,000). A backlog larger than that
// (e.g. the first pass after enabling retention on a very old install) is
// finished across subsequent scheduled ticks rather than running one
// unbounded pass.
const MAX_BATCHES_PER_PASS = 1_000;

/** Tuned constants, exposed for tests and documentation — never mutated at runtime. */
export function getRetentionLimits(): { defaultBatchSize: number; maxBatchesPerPass: number } {
	return { defaultBatchSize: DEFAULT_BATCH_SIZE, maxBatchesPerPass: MAX_BATCHES_PER_PASS };
}

// pg_try_advisory_xact_lock id. Derived from ASCII "RETN" (0x52 0x45 0x54
// 0x4E), distinct from the migration boot lock's 0xA9E1A917 in db/client.ts
// so the two never collide. Exported for tests that need to simulate a
// competing replica by holding this same lock externally.
export const PG_RETENTION_LOCK_ID = 0x5245544e; // 1_380_275_022

export interface RetentionRunResult {
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	rowsDeleted: number;
	/** Session summaries (AGEN-69) deleted by this pass; 0 when skipped or disabled. */
	summariesDeleted: number;
	/** Managed-delivery receipts (AGEN-83) deleted by this pass. Pruned whether or not event retention is on. */
	receiptsDeleted: number;
	/** Session-usage receipts (AGEN-164) deleted by this pass. Pruned whether or not event retention is on. */
	usageReceiptsDeleted: number;
	/** Closed Codex approval rows (AGEN-87) deleted by this pass; 0 when skipped or disabled. Their audit is never touched. */
	approvalsDeleted: number;
	/** Fork tool-call detail (AGEN-123) deleted by this pass. Pruned whether or not event retention is on. */
	forkToolCallsDeleted: number;
	/** Analysis reports (AGEN-165): finished runs deleted, runs whose content was purged, quota rows deleted. Not gated by event retention. */
	analysisRunsDeleted: number;
	analysisReportsPurged: number;
	analysisQuotaRowsDeleted: number;
	/** Layout reports (UI usability campaign) older than 30 days deleted by this pass. Pruned whether or not event retention is on. */
	uiLayoutReportsDeleted: number;
	batches: number;
	retentionDays: number;
	/** true when the setting was unset/0/invalid — the pass did nothing. */
	disabled: boolean;
	/** Set when a Postgres replica skipped because another replica held the lock. */
	skippedReason?: "lock_held_elsewhere" | "already_running";
}

export interface RetentionSkip {
	at: string;
	reason: NonNullable<RetentionRunResult["skippedReason"]>;
}

export interface RetentionStatus {
	lastRun: RetentionRunResult | null;
	/** percy review (TB10 item 5): the last skipped pass, tracked separately
	 *  from lastRun so /health can surface "a pass was skipped" even on a
	 *  tick where a later, successful pass overwrote lastRun. */
	lastSkip: RetentionSkip | null;
	nextRunAt: string | null;
}

let lastRun: RetentionRunResult | null = null;
let lastSkip: RetentionSkip | null = null;
let nextRunAt: string | null = null;
let passInProgress = false;
let scheduledInterval: ReturnType<typeof setInterval> | null = null;

function recordSkip(reason: RetentionSkip["reason"]): void {
	lastSkip = { at: new Date().toISOString(), reason };
}

/** Current retention status for /api/v1/health. */
export function getRetentionStatus(): RetentionStatus {
	return { lastRun, lastSkip, nextRunAt };
}

/** Reset all module state — test-only. */
export function _resetRetentionStateForTest(): void {
	lastRun = null;
	lastSkip = null;
	nextRunAt = null;
	passInProgress = false;
	if (scheduledInterval !== null) {
		clearInterval(scheduledInterval);
		scheduledInterval = null;
	}
}

/** The configured `eventsRetentionDays`, floored; 0 when retention is off (unset, 0, negative or not a number). */
export async function readRetentionDays(): Promise<number> {
	const [row] = await getDb()
		.select()
		.from(settings)
		.where(eq(settings.key, EVENTS_RETENTION_DAYS_KEY))
		.limit(1);
	const raw = row?.value;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.floor(n);
}

/**
 * Delete up to `batchSize` rows older than `cutoff` using `db` (either the
 * shared pool for SQLite, or the current batch's transaction handle for
 * Postgres — see runPostgresBatchLoop). Returns the number of rows deleted.
 *
 * ORDER BY (created_at, id) matches idx_events_created_at_id (migration
 * 0005, percy TB10 item 2) exactly, so both planners can satisfy the WHERE
 * + ORDER BY + LIMIT entirely from the index — no separate sort step.
 */
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
async function deleteBatch(db: any, cutoff: string): Promise<number> {
	const rows: Array<{ id: number }> = await db
		.select({ id: events.id })
		.from(events)
		.where(lt(events.createdAt, cutoff))
		.orderBy(asc(events.createdAt), asc(events.id))
		.limit(batchSize);
	if (rows.length === 0) return 0;
	const ids = rows.map((r) => r.id);
	await db.delete(events).where(inArray(events.id, ids));
	return rows.length;
}

/** SQLite batch loop: no locking (single-replica), each batch is an
 *  independent auto-committing statement — see the module docstring. */
async function runSqliteBatchLoop(
	cutoff: string,
): Promise<{ rowsDeleted: number; batches: number }> {
	let rowsDeleted = 0;
	let batches = 0;
	for (let i = 0; i < MAX_BATCHES_PER_PASS; i++) {
		const deleted = await deleteBatch(getDb(), cutoff);
		if (deleted === 0) break;
		rowsDeleted += deleted;
		batches++;
		// Yield to the event loop between batches so ingest requests (and any
		// other pending work) interleave rather than waiting behind the whole
		// pass.
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return { rowsDeleted, batches };
}

/**
 * Postgres batch loop (percy TB10 item 4): each batch gets its OWN short
 * transaction, re-acquiring `pg_try_advisory_xact_lock` every time. If a
 * batch can't acquire the lock — another replica already holds it — the
 * loop stops immediately; `lockLost` tells the caller to report the pass
 * as skipped. Batches already committed before that point stay deleted.
 */
async function runPostgresBatchLoop(
	cutoff: string,
): Promise<{ rowsDeleted: number; batches: number; lockLost: boolean }> {
	let rowsDeleted = 0;
	let batches = 0;
	for (let i = 0; i < MAX_BATCHES_PER_PASS; i++) {
		let acquired = false;
		let deletedThisBatch = 0;
		await withTransaction(async (tx) => {
			acquired = await tryAdvisoryXactLock(tx);
			if (!acquired) return;
			deletedThisBatch = await deleteBatch(tx, cutoff);
		});
		if (!acquired) {
			return { rowsDeleted, batches, lockLost: true };
		}
		if (deletedThisBatch === 0) break;
		rowsDeleted += deletedThisBatch;
		batches++;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return { rowsDeleted, batches, lockLost: false };
}

/**
 * SQLite space reclaim after a pass that deleted rows. If the database was
 * created with `PRAGMA auto_vacuum = INCREMENTAL`, freed pages can be
 * returned to the OS without a blocking full VACUUM. Existing installs are
 * created with SQLite's default `auto_vacuum = NONE` (see db/client.ts's
 * boot PRAGMAs — auto_vacuum is not among them), so for those, freed space
 * stays in the file until an operator runs a one-time `VACUUM` during a
 * maintenance window (see deploy/k8s/README.md). We never run a blocking
 * full VACUUM automatically here.
 */
function maybeIncrementalVacuum(): void {
	try {
		const sqlite = getSqlite();
		const row = sqlite.prepare("PRAGMA auto_vacuum").get() as Record<string, number> | undefined;
		const mode = row ? Object.values(row)[0] : undefined;
		if (mode === 2) {
			sqlite.exec("PRAGMA incremental_vacuum;");
		}
	} catch (err) {
		console.error("[retention] incremental_vacuum check failed:", err);
	}
}

async function tryAdvisoryXactLock(
	// biome-ignore lint/suspicious/noExplicitAny: postgres-js transaction handle
	tx: any,
): Promise<boolean> {
	const query: SQL = sql`SELECT pg_try_advisory_xact_lock(${PG_RETENTION_LOCK_ID}) AS locked`;
	const result: Array<{ locked: boolean }> = await tx.execute(query);
	return Boolean(result?.[0]?.locked);
}

/** Summaries deleted per batch: a summary row is large (tens of KB), so a batch is smaller than the events batch. */
const SUMMARY_BATCH_SIZE = 500;
const summaryBatchSize = () => Math.min(batchSize, SUMMARY_BATCH_SIZE);

/**
 * Deletes up to a batch of summary rows matching `predicate` with `db` (the shared pool on SQLite,
 * the batch's transaction on Postgres). The ids are selected first and the delete repeats the
 * predicate, so a row claimed for a new generation in between is not deleted; no id comes back
 * from the delete. Returns how many rows it selected.
 */
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
async function deleteSummaryBatch(db: any, predicate: SQL | undefined): Promise<number> {
	const rows: Array<{ id: string }> = await db
		.select({ id: aiSessionSummaries.sessionId })
		.from(aiSessionSummaries)
		.where(predicate)
		.limit(summaryBatchSize());
	if (rows.length === 0) return 0;
	await db.delete(aiSessionSummaries).where(
		and(
			inArray(
				aiSessionSummaries.sessionId,
				rows.map((r) => r.id),
			),
			predicate,
		),
	);
	return rows.length;
}

/**
 * Deletes session summaries (AGEN-69) generated before the cutoff, and a row whose lease lapsed
 * while still `generating` (a crash), in batches. A row with NULL `generated_at` is never matched.
 * Both sides of the comparison are `toDbTimestamp` text. On SQLite the loop yields the event loop
 * between batches. On Postgres each batch is its own transaction that first takes the retention
 * advisory lock, and the loop stops when it cannot: `deleted` is what the earlier batches removed,
 * `lockLost` says the rest was skipped.
 */
export async function deleteExpiredSummaries(
	cutoff: string,
	leaseCutoff: string,
): Promise<{ deleted: number; lockLost: boolean }> {
	const predicate = and(
		lt(aiSessionSummaries.generatedAt, cutoff),
		or(
			ne(aiSessionSummaries.attemptStatus, "generating"),
			lt(aiSessionSummaries.attemptStartedAt, leaseCutoff),
		),
	);
	let deleted = 0;
	for (let i = 0; i < MAX_BATCHES_PER_PASS; i++) {
		if (config.dialect !== "postgres") {
			const batch = await deleteSummaryBatch(getDb(), predicate);
			if (batch === 0) break;
			deleted += batch;
			await new Promise((resolve) => setTimeout(resolve, 0));
			continue;
		}
		let acquired = false;
		let batch = 0;
		await withTransaction(async (tx) => {
			acquired = await tryAdvisoryXactLock(tx);
			if (acquired) batch = await deleteSummaryBatch(tx, predicate);
		});
		if (!acquired) return { deleted, lockLost: true };
		if (batch === 0) break;
		deleted += batch;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return { deleted, lockLost: false };
}

/**
 * How long a managed-delivery receipt is kept: the supervisor outbox keeps an entry at most 24 h,
 * so a replay can arrive up to a day after the original; the rest is margin.
 */
export const RECEIPT_RETENTION_MS = DELIVERY_RECEIPT_RETENTION_MS;

/**
 * The prune's batch select, exported so the plan test explains the very statement the prune runs.
 * Ordered by created_at alone so both planners walk idx_managed_delivery_receipts_created_at.
 */
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
export function expiredReceiptBatchQuery(db: any, cutoff: string, limit: number) {
	return db
		.select({ id: managedDeliveryReceipts.id })
		.from(managedDeliveryReceipts)
		.where(lt(managedDeliveryReceipts.createdAt, cutoff))
		.orderBy(asc(managedDeliveryReceipts.createdAt))
		.limit(limit);
}

/**
 * Deletes managed-delivery receipts (AGEN-83) older than RECEIPT_RETENTION_MS, in batches, running
 * until a batch comes back short or MAX_BATCHES_PER_PASS batches (1,000,000 rows at the production
 * batch size) have gone; the rest waits for the next tick. Its own loop, independent of the events
 * retention setting and of the Postgres advisory lock: receipts are append-only and a second
 * replica deleting the same rows just finds them gone. `created_at` is `toDbTimestamp` text on both
 * sides, so the compare is lexicographic like the events cutoff.
 */
export async function pruneExpiredReceipts(now: Date = new Date()): Promise<number> {
	const cutoff = toDbTimestamp(new Date(now.getTime() - RECEIPT_RETENTION_MS));
	const db = getDb();
	let deleted = 0;
	for (let i = 0; i < MAX_BATCHES_PER_PASS; i++) {
		const rows: Array<{ id: number }> = await expiredReceiptBatchQuery(db, cutoff, batchSize);
		if (rows.length === 0) break;
		await db.delete(managedDeliveryReceipts).where(
			inArray(
				managedDeliveryReceipts.id,
				rows.map((r) => r.id),
			),
		);
		deleted += rows.length;
		if (rows.length < batchSize) break;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return deleted;
}

/**
 * Deletes session-usage receipts (AGEN-164) older than RECEIPT_RETENTION_MS: a receipt only has to outlive
 * the longest a sender can hold a report (the 24 h outbox age plus margin). Batched like the delivery
 * receipts, independent of the events retention setting; a replay after the prune is the only way a report
 * counts twice, and it is bounded by that window.
 */
export async function pruneUsageReceipts(now: Date = new Date()): Promise<number> {
	const cutoff = toDbTimestamp(new Date(now.getTime() - RECEIPT_RETENTION_MS));
	const db = getDb();
	let deleted = 0;
	for (let i = 0; i < MAX_BATCHES_PER_PASS; i++) {
		const rows: Array<{ sessionId: string; runKey: string }> = await db
			.select({ sessionId: sessionUsageRuns.sessionId, runKey: sessionUsageRuns.runKey })
			.from(sessionUsageRuns)
			.where(lt(sessionUsageRuns.createdAt, cutoff))
			.orderBy(asc(sessionUsageRuns.createdAt))
			.limit(batchSize);
		if (rows.length === 0) break;
		for (const r of rows) {
			await db
				.delete(sessionUsageRuns)
				.where(
					and(eq(sessionUsageRuns.sessionId, r.sessionId), eq(sessionUsageRuns.runKey, r.runKey)),
				);
		}
		deleted += rows.length;
		if (rows.length < batchSize) break;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return deleted;
}

/** How long an unredeemed pairing code is kept after it expired. */
export const PAIRING_CODE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Purges pairing codes. An unredeemed code goes 24 h after it expired. A
 * redeemed one is provenance for the key it produced (it is how a device
 * delete knows a key was minted by pairing, and so may be revoked), so it
 * stays for as long as that key is active and goes only once the key is
 * inactive or gone. Independent of the events retention setting: those
 * windows apply even when event retention is off.
 */
export async function deleteExpiredPairingCodes(now: Date = new Date()): Promise<number> {
	const db = getDb();
	const unredeemedCutoff = new Date(now.getTime() - PAIRING_CODE_GRACE_MS).toISOString();
	const unredeemed = await db
		.delete(pairingCodes)
		.where(and(isNull(pairingCodes.redeemedAt), lt(pairingCodes.expiresAt, unredeemedCutoff)))
		.returning({ id: pairingCodes.id });
	const retired = await db
		.delete(pairingCodes)
		.where(
			and(
				isNotNull(pairingCodes.redeemedAt),
				notExists(
					db
						.select({ one: sql`1` })
						.from(apiKeys)
						.where(and(eq(apiKeys.id, pairingCodes.redeemedKeyId), eq(apiKeys.isActive, true))),
				),
			),
		)
		.returning({ id: pairingCodes.id });
	return unredeemed.length + retired.length;
}

/**
 * Run one retention pass. Safe to call directly from tests — does not
 * depend on the interval scheduler.
 */
export async function runRetentionPass(now: Date = new Date()): Promise<RetentionRunResult> {
	// Set the guard synchronously — before any `await` — so two back-to-back
	// (unawaited) calls can't both observe passInProgress === false. JS only
	// yields to another call at an `await` point, so this check-and-set is
	// atomic with respect to any other invocation of this function.
	if (passInProgress) {
		recordSkip("already_running");
		const result: RetentionRunResult = {
			startedAt: now.toISOString(),
			finishedAt: now.toISOString(),
			durationMs: 0,
			rowsDeleted: 0,
			summariesDeleted: 0,
			receiptsDeleted: 0,
			usageReceiptsDeleted: 0,
			approvalsDeleted: 0,
			forkToolCallsDeleted: 0,
			analysisRunsDeleted: 0,
			analysisReportsPurged: 0,
			analysisQuotaRowsDeleted: 0,
			uiLayoutReportsDeleted: 0,
			batches: 0,
			retentionDays: 0,
			disabled: false,
			skippedReason: "already_running",
		};
		return result;
	}
	passInProgress = true;
	const startedAtMs = Date.now();

	try {
		await deleteExpiredPairingCodes(now).catch((err) => {
			console.error("[retention] pairing code purge failed:", err);
		});
		await deleteRevokedDevices(now).catch((err) => {
			console.error("[retention] revoked device purge failed:", err);
		});
		// Before the disabled early return: receipts age out even when event retention is off.
		const receiptsDeleted = await pruneExpiredReceipts(now).catch((err) => {
			console.error("[retention] delivery receipt prune failed:", err);
			return 0;
		});
		const usageReceiptsDeleted = await pruneUsageReceipts(now).catch((err) => {
			console.error("[retention] usage receipt prune failed:", err);
			return 0;
		});
		const days = await readRetentionDays();
		// Also before the disabled return: detail is kept 7 days (sooner when event retention is shorter).
		const forkToolCallsDeleted = await pruneForkToolCalls(now, days).catch((err) => {
			console.error("[retention] fork tool detail prune failed:", err);
			return 0;
		});
		// Analysis runs (AGEN-165): hidden ones are purged, old ones deleted, quota rows aged out. Each pass has its own catch.
		const analysisReportsPurged = await purgeHiddenRuns(now).catch((err) => {
			console.error("[retention] analysis hidden-run purge failed:", err);
			return 0;
		});
		const analysisRunsDeleted = await pruneAnalysisRuns(now, days).catch((err) => {
			console.error("[retention] analysis run prune failed:", err);
			return 0;
		});
		const analysisQuotaRowsDeleted = await pruneAnalysisQuota(now).catch((err) => {
			console.error("[retention] analysis quota prune failed:", err);
			return 0;
		});
		await pruneWorklogRows(now, days).catch((err) => {
			console.error("[retention] work log settings prune failed:", err);
			return 0;
		});
		// Layout reports (UI usability campaign): 30 days, whether or not event retention is on. While opted out
		// both tables are emptied instead and the saved ping payload loses its `ui_layouts` field.
		const uiLayoutReportsDeleted = await pruneUiLayoutReports(now).catch((err) => {
			console.error("[retention] layout report prune failed:", err);
			return 0;
		});
		await enforceUiLayoutOptOut().catch((err) => {
			console.error("[retention] layout report opt-out cleanup failed:", err);
		});
		if (days <= 0) {
			lastRun = {
				startedAt: now.toISOString(),
				finishedAt: now.toISOString(),
				durationMs: 0,
				rowsDeleted: 0,
				summariesDeleted: 0,
				receiptsDeleted,
				usageReceiptsDeleted,
				approvalsDeleted: 0,
				forkToolCallsDeleted,
				analysisRunsDeleted,
				analysisReportsPurged,
				analysisQuotaRowsDeleted,
				uiLayoutReportsDeleted,
				batches: 0,
				retentionDays: 0,
				disabled: true,
			};
			return lastRun;
		}

		const cutoff = toDbTimestamp(new Date(now.getTime() - days * 24 * 60 * 60 * 1000));

		let rowsDeleted = 0;
		let batches = 0;
		let skippedReason: RetentionRunResult["skippedReason"];

		if (config.dialect === "postgres") {
			const result = await runPostgresBatchLoop(cutoff);
			rowsDeleted = result.rowsDeleted;
			batches = result.batches;
			if (result.lockLost) skippedReason = "lock_held_elsewhere";
		} else {
			const result = await runSqliteBatchLoop(cutoff);
			rowsDeleted = result.rowsDeleted;
			batches = result.batches;
			if (rowsDeleted > 0) {
				maybeIncrementalVacuum();
			}
		}

		let summariesDeleted = 0;
		if (!skippedReason) {
			const leaseCutoff = toDbTimestamp(new Date(now.getTime() - summaryLeaseSeconds() * 1000));
			const summaries = await deleteExpiredSummaries(cutoff, leaseCutoff);
			summariesDeleted = summaries.deleted;
			if (summaries.lockLost) skippedReason = "lock_held_elsewhere";
		}

		// Closed Codex approval rows go with the events they annotate. Open rows never do, and the
		// audit is never touched. Idempotent across replicas (a second one finds the rows gone), so
		// it takes no lock; a failure here must not hide the pass that already deleted events.
		const approvalsDeleted = await deleteClosedApprovals(
			new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString(),
			batchSize,
			MAX_BATCHES_PER_PASS,
		).catch((err) => {
			console.error("[retention] closed approval prune failed:", err);
			return 0;
		});

		if (skippedReason) recordSkip(skippedReason);

		const finishedAtMs = Date.now();
		lastRun = {
			startedAt: new Date(startedAtMs).toISOString(),
			finishedAt: new Date(finishedAtMs).toISOString(),
			durationMs: finishedAtMs - startedAtMs,
			rowsDeleted,
			summariesDeleted,
			receiptsDeleted,
			usageReceiptsDeleted,
			approvalsDeleted,
			forkToolCallsDeleted,
			analysisRunsDeleted,
			analysisReportsPurged,
			analysisQuotaRowsDeleted,
			uiLayoutReportsDeleted,
			batches,
			retentionDays: days,
			disabled: false,
			...(skippedReason ? { skippedReason } : {}),
		};
		return lastRun;
	} finally {
		passInProgress = false;
	}
}

/**
 * Start the periodic retention timer. Idempotent — calling twice clears the
 * previous interval first (mirrors the single-instance assumption the rest
 * of index.ts's periodic jobs make; see WatcherRunner.start()).
 */
export function scheduleRetentionInterval(intervalMs: number): void {
	if (scheduledInterval !== null) clearInterval(scheduledInterval);
	nextRunAt = new Date(Date.now() + intervalMs).toISOString();
	scheduledInterval = setInterval(() => {
		nextRunAt = new Date(Date.now() + intervalMs).toISOString();
		void runRetentionPass().catch((err) => {
			console.error("[retention] pass failed:", err);
		});
	}, intervalMs);
}
