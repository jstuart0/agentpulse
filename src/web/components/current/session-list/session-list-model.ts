import {
	type ActiveOperationalStatus,
	type OperationalStatus,
	getOperationalStatus,
} from "../../../../shared/session-state.js";
import { parseStoredTimestamp } from "../../../../shared/timestamp.js";
import type { Session } from "../../../../shared/types.js";

/** The reads' limits: waiting, error and the recent page (by last activity). */
export const WAITING_LIMIT = 25;
export const ERROR_LIMIT = 25;
export const RECENT_LIMIT = 50;

export type ListGroupId = "needs" | "working" | "idle";

/** Fixed headers. There is no per-group "+N more": no honest remaining count exists per group. */
export const GROUP_HEADINGS: Record<ListGroupId, string> = {
	needs: "Needs you",
	working: "Working",
	idle: "Idle and other",
};

export const GROUP_ORDER: readonly ListGroupId[] = ["needs", "working", "idle"];

/** The state the row is in: the server's own word when the row carries one (card rows and live rows do), else the classifier. */
export function statusOf(session: Session): OperationalStatus {
	return session.operationalStatus ?? getOperationalStatus(session);
}

export function groupOf(status: OperationalStatus): ListGroupId {
	if (status === "waiting" || status === "error") return "needs";
	return status === "working" ? "working" : "idle";
}

/** One read's rows, or null while it has none to give (loading, or failed before it ever answered). */
export type ReadRows = readonly Session[] | null;

export interface ModelInput {
	waiting: ReadRows;
	error: ReadRows;
	recent: ReadRows;
	/** The session the page is showing, fetched by id: always listed. */
	current: Session | null;
	/** The status card that narrows the list (the dashboard's), or null. */
	statusFilter: ActiveOperationalStatus | null;
	/** Stats said the operational scan was capped. */
	statsTruncated: boolean;
}

export interface ListGroup {
	id: ListGroupId;
	heading: string;
	rows: Session[];
}

export interface ListModel {
	groups: ListGroup[];
	/** Lines under the Needs you group naming a read that came back full. */
	needsNotes: string[];
	/** "Counts may be incomplete." when stats said so. */
	countsNote: string | null;
	rowCount: number;
}

function recency(session: Session): number {
	return parseStoredTimestamp(session.lastActivityAt) ?? 0;
}

function byRecency(a: Session, b: Session): number {
	return recency(b) - recency(a) || (a.sessionId < b.sessionId ? -1 : 1);
}

function fullNote(kind: "waiting" | "error", limit: number): string {
	return `Showing the first ${limit} ${kind} sessions`;
}

/**
 * Merges the reads: dedup by session id, waiting and error rows first so their copy wins over a recent one, then
 * the recent page, then the current session if none of them held it. Each row lands in the group its own state
 * names; a group is ordered by last activity, newest first.
 */
export function buildModel(input: ModelInput): ListModel {
	const byId = new Map<string, Session>();
	const add = (rows: ReadRows) => {
		for (const row of rows ?? []) if (!byId.has(row.sessionId)) byId.set(row.sessionId, row);
	};
	add(input.waiting);
	add(input.error);
	add(input.recent);
	if (input.current && !byId.has(input.current.sessionId)) {
		byId.set(input.current.sessionId, input.current);
	}

	const buckets: Record<ListGroupId, Session[]> = { needs: [], working: [], idle: [] };
	for (const row of byId.values()) {
		const status = statusOf(row);
		const isCurrent = row.sessionId === input.current?.sessionId;
		// A status card narrows the list, but the page's own session stays so the list always says where you are.
		if (input.statusFilter && status !== input.statusFilter && !isCurrent) continue;
		buckets[groupOf(status)].push(row);
	}
	const groups: ListGroup[] = GROUP_ORDER.map((id) => ({
		id,
		heading: GROUP_HEADINGS[id],
		rows: buckets[id].sort(byRecency),
	}));

	const needsNotes: string[] = [];
	if ((input.waiting?.length ?? 0) >= WAITING_LIMIT)
		needsNotes.push(fullNote("waiting", WAITING_LIMIT));
	if ((input.error?.length ?? 0) >= ERROR_LIMIT) needsNotes.push(fullNote("error", ERROR_LIMIT));

	return {
		groups,
		needsNotes,
		countsNote: input.statsTruncated ? "Counts may be incomplete." : null,
		rowCount: byId.size,
	};
}
