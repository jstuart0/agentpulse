/**
 * The analysis scope reader (AGEN-165, D13, D15, step 13): what a window holds, for the preview and for the run's
 * scope, without reading event bodies.
 *
 * The exact id range decides membership: two point reads through `idx_events_created_at_id` give the first and the
 * last event id inside `[from, to)` (whole seconds, the stored form), and every per-session figure is then read from
 * the covering `(session_id, id)` index alone. `created_at` is read only for the two edge rows of a session.
 *
 * Skew, stated: ids are allocated before commit, so on Postgres an event can commit with an id out of `created_at`
 * order and the range can miscount by the few events in flight at its two edges. This is display only: execution
 * filters the rows it loads by their own `created_at`.
 */
import { type SQL, inArray, sql } from "drizzle-orm";
import type { AnalysisPreviewSession } from "../../../../shared/analysis-report.js";
import { config } from "../../../config.js";
import { getDb } from "../../../db/client.js";
import { sessions } from "../../../db/schema/index.js";
import { executeRows } from "../../../db/sql-helpers.js";
import { runInOwnTurn } from "../../../util/own-turn.js";
import { EFFECTIVE_MACHINE } from "../../effective-machine.js";
import { toDbTimestamp } from "../../util/db-time.js";
import { literalInt } from "../session-summary/evidence-loader.js";
import {
	ACTION_ROW_CAP,
	CHUNK_SIZE,
	MAX_CHUNKS,
	SPINE_ROW_CAP,
} from "../session-summary/limits.js";

export const DEFAULT_SCAN_CAP = CHUNK_SIZE * MAX_CHUNKS;

export const ANALYSIS_READS = {
	keyEventsPerSession: SPINE_ROW_CAP,
	actionsPerSession: ACTION_ROW_CAP,
	scanEvents: DEFAULT_SCAN_CAP,
} as const;

export interface IdRange {
	lo: number;
	hi: number;
}

type Row = Record<string, unknown>;

async function rows(query: SQL): Promise<Row[]> {
	return runInOwnTurn(() => executeRows<Row>(getDb(), query));
}

/** The first and last event id inside `[from, to)`, or null when no event falls inside. */
export async function resolveWindowRange(from: Date, to: Date): Promise<IdRange | null> {
	const start = toDbTimestamp(from);
	const end = toDbTimestamp(to);
	const [lo] = await rows(
		sql`SELECT id FROM events WHERE created_at >= ${start} ORDER BY created_at, id LIMIT 1`,
	);
	const [hi] = await rows(
		sql`SELECT id FROM events WHERE created_at < ${end} ORDER BY created_at DESC, id DESC LIMIT 1`,
	);
	if (!lo || !hi) return null;
	const range = { lo: Number(lo.id), hi: Number(hi.id) };
	return range.lo > range.hi ? null : range;
}

const ID_OPEN_LOW = 0;
/** events.id is a 32-bit integer on Postgres; a wider bound is a type error there. */
const ID_OPEN_HIGH = 2_147_483_647;

/**
 * "This session's events with ids in [lo, hi]" as a predicate on `events`. On Postgres the equality-plus-range form
 * lets the planner pick the single-column index or the primary key and read far past the session, so the range is
 * written as two row comparisons on `(session_id, id)`, which is one contiguous slice of `idx_events_session_id_id`
 * (the same reason the summary's stale probe is written that way); an open end takes the widest id, so the slice
 * never leaves the session. SQLite's equality form is a true seek. `sessionIdSql` is a bound value or a column
 * reference; `lo`/`hi` null mean open.
 */
export function sessionEventsInRange(
	sessionIdSql: SQL,
	lo: number | null,
	hi: number | null,
	alias = "events",
): SQL {
	const sessionColumn = sql.raw(`${alias}.session_id`);
	const idColumn = sql.raw(`${alias}.id`);
	if (config.dialect === "postgres") {
		return sql`(${sessionColumn}, ${idColumn}) >= (${sessionIdSql}, ${lo ?? ID_OPEN_LOW}) AND (${sessionColumn}, ${idColumn}) <= (${sessionIdSql}, ${hi ?? ID_OPEN_HIGH})`;
	}
	const lower = lo === null ? sql`` : sql` AND ${idColumn} >= ${lo}`;
	const upper = hi === null ? sql`` : sql` AND ${idColumn} <= ${hi}`;
	return sql`${sessionColumn} = ${sessionIdSql}${lower}${upper}`;
}

async function cappedCount(sessionId: string, lo: number, hi: number | null, cap: number) {
	const [row] = await rows(
		sql`SELECT COUNT(*) AS n FROM (SELECT 1 FROM events WHERE ${sessionEventsInRange(sql`${sessionId}`, lo, hi)} LIMIT ${literalInt(cap + 1)}) AS capped`,
	);
	return Number(row?.n ?? 0);
}

/** Postgres orders by the index's own key so the slice is read in index order. */
function edgeOrder(last: boolean): SQL {
	if (config.dialect === "postgres") {
		return last ? sql`ORDER BY session_id DESC, id DESC` : sql`ORDER BY session_id, id`;
	}
	return last ? sql`ORDER BY id DESC` : sql`ORDER BY id`;
}

async function edgeTime(sessionId: string, bound: number, last: boolean): Promise<string | null> {
	const query = last
		? sql`SELECT created_at FROM events WHERE ${sessionEventsInRange(sql`${sessionId}`, null, bound)} ${edgeOrder(true)} LIMIT 1`
		: sql`SELECT created_at FROM events WHERE ${sessionEventsInRange(sql`${sessionId}`, bound, null)} ${edgeOrder(false)} LIMIT 1`;
	const [row] = await rows(query);
	return row ? String(row.created_at) : null;
}

export interface SessionMeta {
	sessionId: string;
	label: string;
	agentType: string;
	machine: string | null;
}

/** Display fields for these sessions, ids in the given order; missing sessions are absent. */
export async function readSessionMeta(ids: readonly string[]): Promise<Map<string, SessionMeta>> {
	const out = new Map<string, SessionMeta>();
	if (ids.length === 0) return out;
	const found = await getDb()
		.select({
			sessionId: sessions.sessionId,
			label: sessions.displayName,
			agentType: sessions.agentType,
			machine: EFFECTIVE_MACHINE,
		})
		.from(sessions)
		.where(inArray(sessions.sessionId, [...ids]));
	for (const row of found) {
		out.set(row.sessionId, {
			sessionId: row.sessionId,
			label: row.label ?? row.sessionId.slice(0, 8),
			agentType: row.agentType,
			machine: row.machine ?? null,
		});
	}
	return out;
}

export interface WindowCounts {
	range: IdRange | null;
	sessions: Map<
		string,
		Omit<AnalysisPreviewSession, "consented" | "label" | "agentType" | "machine">
	>;
}

/** Per-session counts inside the window, sequentially (each statement takes its own turn). */
export async function countWindow(
	ids: readonly string[],
	from: Date,
	to: Date,
	scanCap = DEFAULT_SCAN_CAP,
): Promise<WindowCounts> {
	const range = await resolveWindowRange(from, to);
	const out: WindowCounts["sessions"] = new Map();
	for (const sessionId of ids) {
		if (!range) {
			out.set(sessionId, {
				sessionId,
				eventsInRange: 0,
				eventsInRangeCapped: false,
				windowBeyondScan: false,
				firstEventAt: null,
				lastEventAt: null,
			});
			continue;
		}
		const inRange = await cappedCount(sessionId, range.lo, range.hi, scanCap);
		const beyond = await cappedCount(sessionId, range.lo, null, scanCap);
		out.set(sessionId, {
			sessionId,
			eventsInRange: Math.min(inRange, scanCap),
			eventsInRangeCapped: inRange > scanCap,
			windowBeyondScan: beyond > scanCap,
			firstEventAt: inRange > 0 ? await edgeTime(sessionId, range.lo, false) : null,
			lastEventAt: inRange > 0 ? await edgeTime(sessionId, range.hi, true) : null,
		});
	}
	return { range, sessions: out };
}
