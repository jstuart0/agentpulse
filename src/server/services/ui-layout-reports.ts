/**
 * Which layout (Classic or Current) each reporting identity last used (UI usability campaign, AGEN-188).
 *
 * The only file that names `ui_layout_reports` and `ui_layout_counters` (`ui-layout-reports.guard.test.ts`).
 * Nothing here returns an identity: the readers return counts. Identities are `users.id`, else an API key id,
 * else `local`; they are stored so one identity is one row, and pruned after 30 days.
 *
 * Write path (`recordUiLayout`), one transaction, every statement on `tx`:
 *   1. UPDATE the identity's row. A row that exists always refreshes, at and above the cap.
 *   2. Changed 0 rows: take the cap lock (Postgres `pg_advisory_xact_lock`, held to commit; SQLite's transaction
 *      FIFO already runs one transaction at a time), count, and below the cap INSERT ... ON CONFLICT DO UPDATE.
 *   3. At or above the cap: run the UPDATE of step 1 once more (a transaction that committed while this one
 *      waited for the lock may have inserted this very identity), and only if that also changes 0 rows insert
 *      nothing and count `refused_over_cap`.
 * The cap is exact in both dialects because every count-and-insert runs under the lock or the FIFO.
 */
import { and, count, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { uiLayoutCounters, uiLayoutReports } from "../db/schema/index.js";
import { withTransaction } from "../db/with-transaction.js";
import { toDbTimestamp } from "./util/db-time.js";

export type UiLayout = "classic" | "current";
export type UiLayoutReason = "load" | "switch" | "default_change";
export const UI_LAYOUTS: readonly UiLayout[] = ["classic", "current"];
export const UI_LAYOUT_REASONS: readonly UiLayoutReason[] = ["load", "switch", "default_change"];
/** Which arrangement of the Current layout's session list an identity uses: by state, or as a project tree. */
export type UiSessionList = "status" | "tree";
export const UI_SESSION_LISTS: readonly UiSessionList[] = ["status", "tree"];

/** Most identities kept at once. */
export const UI_LAYOUT_REPORT_CAP = 10_000;
/** A report older than this is pruned and is not counted. */
export const UI_LAYOUT_WINDOW_DAYS = 30;
const WINDOW_MS = UI_LAYOUT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 1_000;
const MAX_PRUNE_BATCHES = 1_000;

/** pg_advisory_xact_lock id for the cap: ASCII "UILR", distinct from the admin, retention and boot lock ids (a test holds it). */
export const UI_LAYOUT_CAP_LOCK_ID = 0x55494c52;

export const SWITCHED_TO_CLASSIC = "switched_to_classic";
export const REFUSED_OVER_CAP = "refused_over_cap";

export type RecordResult = "stored" | "refused_over_cap";

export interface UiLayoutCounts {
	current: number;
	classic: number;
	switched_to_classic: number;
	/** Identities on the Current layout by session list; a Current report that didn't say counts in neither. */
	list_status: number;
	list_tree: number;
	window_days: number;
}

const MAX_COUNT = 2_000_000_000;

/** Clamps a stored count to a safe, non-negative integer. */
function clampCount(value: unknown): number {
	const n = typeof value === "number" ? Math.trunc(value) : 0;
	return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_COUNT) : 0;
}

// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
async function incrementCounter(tx: any, name: string): Promise<void> {
	await tx
		.insert(uiLayoutCounters)
		.values({ name, count: 1 })
		.onConflictDoUpdate({
			target: uiLayoutCounters.name,
			set: { count: sql`${uiLayoutCounters.count} + 1` },
		});
}

export async function recordUiLayout(
	input: {
		identity: string;
		layout: UiLayout;
		reason: UiLayoutReason;
		/** Current only; a report without it (Classic, or one that didn't say) leaves the column null. */
		sessionList?: UiSessionList | null;
	},
	now: Date = new Date(),
): Promise<RecordResult> {
	const reportedAt = toDbTimestamp(now);
	const { identity, layout } = input;
	const sessionList = layout === "current" ? (input.sessionList ?? null) : null;
	return withTransaction(async (tx): Promise<RecordResult> => {
		const refresh = async (): Promise<boolean> => {
			const rows: unknown[] = await tx
				.update(uiLayoutReports)
				.set({ layout, reportedAt, sessionList })
				.where(eq(uiLayoutReports.identity, identity))
				.returning({ identity: uiLayoutReports.identity });
			return rows.length > 0;
		};

		let stored = await refresh();
		if (!stored) {
			if (config.dialect === "postgres") {
				await tx.execute(sql`SELECT pg_advisory_xact_lock(${UI_LAYOUT_CAP_LOCK_ID})`);
			}
			const [row] = await tx.select({ n: count() }).from(uiLayoutReports);
			if (clampCount(row?.n) < UI_LAYOUT_REPORT_CAP) {
				await tx
					.insert(uiLayoutReports)
					.values({ identity, layout, reportedAt, sessionList })
					.onConflictDoUpdate({
						target: uiLayoutReports.identity,
						set: { layout, reportedAt, sessionList },
					});
				stored = true;
			} else {
				stored = await refresh();
			}
		}
		if (!stored) {
			await incrementCounter(tx, REFUSED_OVER_CAP);
			return "refused_over_cap";
		}
		if (input.reason === "switch" && layout === "classic") {
			await incrementCounter(tx, SWITCHED_TO_CLASSIC);
		}
		return "stored";
	});
}

/** Counts of identities with a report in the last 30 days, by layout, and the switch counter; null when there are none. */
export async function readUiLayoutCounts(now: Date = new Date()): Promise<UiLayoutCounts | null> {
	const db = getDb();
	const since = toDbTimestamp(new Date(now.getTime() - WINDOW_MS));
	const rows: Array<{ layout: string; sessionList: string | null; n: number }> = await db
		.select({
			layout: uiLayoutReports.layout,
			sessionList: uiLayoutReports.sessionList,
			n: count(),
		})
		.from(uiLayoutReports)
		.where(gte(uiLayoutReports.reportedAt, since))
		.groupBy(uiLayoutReports.layout, uiLayoutReports.sessionList);
	let current = 0;
	let classic = 0;
	let listStatus = 0;
	let listTree = 0;
	for (const row of rows) {
		const n = clampCount(row.n);
		if (row.layout === "current") {
			current = Math.min(current + n, MAX_COUNT);
			if (row.sessionList === "status") listStatus = n;
			else if (row.sessionList === "tree") listTree = n;
		} else if (row.layout === "classic") classic = Math.min(classic + n, MAX_COUNT);
	}
	if (current + classic === 0) return null;
	const [counter] = await db
		.select({ n: uiLayoutCounters.count })
		.from(uiLayoutCounters)
		.where(eq(uiLayoutCounters.name, SWITCHED_TO_CLASSIC))
		.limit(1);
	return {
		current,
		classic,
		switched_to_classic: clampCount(counter?.n),
		list_status: listStatus,
		list_tree: listTree,
		window_days: UI_LAYOUT_WINDOW_DAYS,
	};
}

/** Deletes reports older than 30 days, in batches of 1,000. Independent of the event retention setting. */
export async function pruneUiLayoutReports(now: Date = new Date()): Promise<number> {
	const cutoff = toDbTimestamp(new Date(now.getTime() - WINDOW_MS));
	const db = getDb();
	let deleted = 0;
	for (let i = 0; i < MAX_PRUNE_BATCHES; i++) {
		const rows: Array<{ identity: string }> = await db
			.select({ identity: uiLayoutReports.identity })
			.from(uiLayoutReports)
			.where(lt(uiLayoutReports.reportedAt, cutoff))
			.orderBy(uiLayoutReports.reportedAt)
			.limit(PRUNE_BATCH_SIZE);
		if (rows.length === 0) break;
		await db.delete(uiLayoutReports).where(
			and(
				lt(uiLayoutReports.reportedAt, cutoff),
				inArray(
					uiLayoutReports.identity,
					rows.map((r) => r.identity),
				),
			),
		);
		deleted += rows.length;
		if (rows.length < PRUNE_BATCH_SIZE) break;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	return deleted;
}

/** Empties both tables: what an opted-out instance does at boot and on each retention pass. */
export async function clearUiLayoutData(): Promise<void> {
	const db = getDb();
	await db.delete(uiLayoutReports);
	await db.delete(uiLayoutCounters);
}
