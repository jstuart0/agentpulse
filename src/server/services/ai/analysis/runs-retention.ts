/**
 * Retention of analysis runs (AGEN-165, D7, D12): hidden runs are purged, old runs are deleted, stuck rows are
 * ended through `endRun` first, and quota rows age out. All of it runs whether or not event retention is on
 * (the 90-day window shortens to a positive event-retention window), so none of it takes the events lock:
 * every statement is conditional and a second replica finds the work done.
 */
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb } from "../../../db/client.js";
import {
	aiAnalysisQuota,
	aiAnalysisRuns,
	analysisWorklogEdits,
	analysisWorklogSettings,
	analysisWorklogZones,
	users,
} from "../../../db/schema/index.js";
import { withTransaction } from "../../../db/with-transaction.js";
import { derivedDataCutoffMs } from "../../retention-cutoff.js";
import { endRunAlone, hiddenExpression, purgeRunInTx } from "./runs-store.js";

export const ANALYSIS_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;
const MAX_BATCHES = 200;
const TERMINAL = ["succeeded", "failed", "cancelled"] as const;

/** The candidates statement, exported so a test can read its plan. */
export function hiddenCandidatesQuery(limit: number) {
	return (
		getDb()
			.select({ id: aiAnalysisRuns.id })
			.from(aiAnalysisRuns)
			// `purged_at IS NULL` is the partial index's own predicate; a NOT IN keeps the planner on that index (a
			// positive IN would send it to the status index and a sort). Terminal means not queued or running.
			.where(
				and(
					sql`${aiAnalysisRuns.purgedAt} IS NULL AND ${aiAnalysisRuns.status} NOT IN ('queued', 'running')`,
					hiddenExpression,
				),
			)
			.orderBy(asc(aiAnalysisRuns.createdAt), asc(aiAnalysisRuns.id))
			.limit(limit)
	);
}

/** Finished runs that are hidden (a session lost its consent, or was deleted) lose their content. */
export async function purgeHiddenRuns(now: Date = new Date()): Promise<number> {
	let purged = 0;
	for (let batch = 0; batch < MAX_BATCHES; batch++) {
		const rows = await hiddenCandidatesQuery(BATCH);
		if (rows.length === 0) break;
		let done = 0;
		for (const { id } of rows) {
			const changed = await withTransaction((tx) => purgeRunInTx(tx, id, "consent_missing", now));
			if (changed) done++;
		}
		purged += done;
		// A batch that purged nothing would be read again forever: another replica got there first.
		if (done === 0 || rows.length < BATCH) break;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return purged;
}

/**
 * Deletes finished runs older than the cutoff (links go with them). A row still `running` with an expired lease
 * and older than the cutoff is ended through `endRun` first, so its slot and quota unit are released.
 */
export async function pruneAnalysisRuns(now: Date, eventRetentionDays: number): Promise<number> {
	const cutoff = new Date(
		derivedDataCutoffMs(now, ANALYSIS_RETENTION_DAYS * DAY_MS, eventRetentionDays),
	).toISOString();
	const stuck = await getDb()
		.select({ id: aiAnalysisRuns.id })
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.status, "running"),
				lt(aiAnalysisRuns.leaseExpiresAt, now.toISOString()),
				lt(aiAnalysisRuns.createdAt, cutoff),
			),
		)
		.limit(BATCH);
	for (const { id } of stuck) {
		await endRunAlone(id, {
			status: "failed",
			code: "interrupted",
			guard: { from: "running", leaseExpiredBefore: now.toISOString() },
			now,
		});
	}
	let deleted = 0;
	for (let batch = 0; batch < MAX_BATCHES; batch++) {
		const rows = await getDb()
			.select({ id: aiAnalysisRuns.id })
			.from(aiAnalysisRuns)
			.where(
				and(inArray(aiAnalysisRuns.status, [...TERMINAL]), lt(aiAnalysisRuns.createdAt, cutoff)),
			)
			.orderBy(asc(aiAnalysisRuns.createdAt), asc(aiAnalysisRuns.id))
			.limit(BATCH);
		if (rows.length === 0) break;
		await getDb()
			.delete(aiAnalysisRuns)
			.where(
				inArray(
					aiAnalysisRuns.id,
					rows.map((r) => r.id),
				),
			);
		deleted += rows.length;
		if (rows.length < BATCH) break;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return deleted;
}

/** The UTC date `days` before `now`, as the quota table's `cap_date` text. */
function utcDateDaysBefore(now: Date, days: number): string {
	return new Date(now.getTime() - days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Deletes quota rows two or more days old, unless a queued or running run still belongs to that subject and
 * cap-day (its release has to find the row).
 */
export async function pruneAnalysisQuota(now: Date = new Date()): Promise<number> {
	const cutoff = utcDateDaysBefore(now, 2);
	const removed = await getDb()
		.delete(aiAnalysisQuota)
		.where(
			and(
				sql`${aiAnalysisQuota.capDate} <= ${cutoff}`,
				sql`NOT EXISTS (SELECT 1 FROM ${aiAnalysisRuns} WHERE ${aiAnalysisRuns.subject} = ${aiAnalysisQuota.subject} AND ${aiAnalysisRuns.capDate} = ${aiAnalysisQuota.capDate} AND ${aiAnalysisRuns.status} IN ('queued', 'running'))`,
			),
		)
		.returning({ subject: aiAnalysisQuota.subject });
	return removed.length;
}

/**
 * The work log's small tables (AGEN-166): settings rows whose person was deleted go, zone rows of a subject with no
 * settings row go, and zone history older than the newest row at or before the retention cutoff goes (that newest row
 * still says which zone was in force on the cutoff date, so an old log's day window can be worked out).
 * Saved edits of a purged run go too: a binary from before editing purges runs without knowing that table.
 */
export async function pruneWorklogRows(now: Date, eventRetentionDays: number): Promise<number> {
	const cutoffDate = new Date(
		derivedDataCutoffMs(now, ANALYSIS_RETENTION_DAYS * DAY_MS, eventRetentionDays),
	)
		.toISOString()
		.slice(0, 10);
	const db = getDb();
	const purgedEdits = await db
		.delete(analysisWorklogEdits)
		.where(
			sql`EXISTS (SELECT 1 FROM ${aiAnalysisRuns} WHERE ${aiAnalysisRuns.id} = ${analysisWorklogEdits.runId} AND ${aiAnalysisRuns.purgedAt} IS NOT NULL)`,
		)
		.returning({ id: analysisWorklogEdits.id });
	const orphanSettings = await db
		.delete(analysisWorklogSettings)
		.where(
			and(
				sql`${analysisWorklogSettings.userId} IS NOT NULL`,
				sql`NOT EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${analysisWorklogSettings.userId})`,
			),
		)
		.returning({ subject: analysisWorklogSettings.subject });
	const orphanZones = await db
		.delete(analysisWorklogZones)
		.where(
			sql`NOT EXISTS (SELECT 1 FROM ${analysisWorklogSettings} WHERE ${analysisWorklogSettings.subject} = ${analysisWorklogZones.subject})`,
		)
		.returning({ subject: analysisWorklogZones.subject });
	const oldZones = await db
		.delete(analysisWorklogZones)
		.where(
			sql`${analysisWorklogZones.effectiveFrom} < (SELECT MAX(z2.effective_from) FROM analysis_worklog_zones z2 WHERE z2.subject = ${analysisWorklogZones.subject} AND z2.effective_from <= ${cutoffDate})`,
		)
		.returning({ subject: analysisWorklogZones.subject });
	return purgedEdits.length + orphanSettings.length + orphanZones.length + oldZones.length;
}
