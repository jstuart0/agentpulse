import { parseStoredTimestamp } from "../../../../shared/timestamp.js";
import type { Session } from "../../../../shared/types.js";

/** One project node's sessions: how many the server returns for a node, and the words around them. */
export const NODE_LIMIT = 25;
export const NOTE_LOADING = "Loading sessions…";
export const NOTE_FAILED = "Couldn't load this project's sessions.";
export const NOTE_EMPTY = "No recent sessions";
export const NOTE_TRUNCATED = `Showing the ${NODE_LIMIT} most recent`;
export const ACTION_SEE_ALL = "See all on the dashboard";
export const ACTION_RETRY = "Retry";

export interface ProjectRef {
	id: string;
	name: string;
}

/** What the tree knows about one expanded node's read. */
export interface NodeView {
	status: "loading" | "ready" | "failed";
	rows: readonly Session[] | null;
	/** Every session of the project, in any state: only used to say there are more than the rows shown. */
	total: number | null;
}

interface Placement {
	/** The DOM id and the key the keyboard model moves between. */
	id: string;
	projectId: string;
	label: string;
	level: 1 | 2;
	setSize: number;
	posInSet: number;
}

export type TreeItem =
	| (Placement & { kind: "project"; level: 1; expanded: boolean; groupId: string })
	| (Placement & { kind: "session"; level: 2; session: Session; outsideRows: boolean })
	| (Placement & { kind: "note"; level: 2 })
	| (Placement & { kind: "retry" | "seeAll"; level: 2 });

export const projectItemId = (projectId: string) => `p:${projectId}`;
export const groupDomId = (projectId: string) => `g:${projectId}`;

/** Project nodes by name (case-insensitive, then id): a stable order that doesn't move with activity. */
export function sortProjects(projects: readonly ProjectRef[]): ProjectRef[] {
	return [...projects].sort(
		(a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id),
	);
}

/** The page's own session among rows the server sent newest first: where its own activity time puts it (the end when it is older than all of them). */
function placeByRecency(rows: readonly Session[], current: Session): Session[] {
	const at = parseStoredTimestamp(current.lastActivityAt);
	const index =
		at === null
			? 0
			: rows.findIndex((r) => {
					const t = parseStoredTimestamp(r.lastActivityAt);
					return t !== null && t < at;
				});
	const into = index === -1 ? rows.length : index;
	return [...rows.slice(0, into), current, ...rows.slice(into)];
}

function childrenOf(
	projectId: string,
	node: NodeView | undefined,
	current: Session | null,
): TreeItem[] {
	const out: Array<Omit<Placement, "setSize" | "posInSet"> & Record<string, unknown>> = [];
	const base = (id: string, label: string) => ({ id, projectId, label, level: 2 as const });
	const rows = node?.rows ?? null;
	if (rows === null) {
		if (node?.status === "failed") {
			out.push({ ...base(`n:failed:${projectId}`, NOTE_FAILED), kind: "note" });
			out.push({ ...base(`r:${projectId}`, ACTION_RETRY), kind: "retry" });
		} else {
			out.push({ ...base(`n:loading:${projectId}`, NOTE_LOADING), kind: "note" });
		}
	} else {
		const addCurrent =
			current !== null &&
			current.projectId === projectId &&
			!rows.some((r) => r.sessionId === current.sessionId);
		const shown = addCurrent ? placeByRecency(rows, current) : rows;
		if (shown.length === 0) {
			out.push({ ...base(`n:empty:${projectId}`, NOTE_EMPTY), kind: "note" });
		}
		for (const session of shown) {
			out.push({
				...base(`s:${projectId}:${session.sessionId}`, session.displayName ?? session.sessionId),
				kind: "session",
				session,
				outsideRows: addCurrent && session.sessionId === current.sessionId,
			});
		}
		if (node?.total != null && node.total > rows.length) {
			out.push({ ...base(`n:more:${projectId}`, NOTE_TRUNCATED), kind: "note" });
			out.push({ ...base(`a:${projectId}`, ACTION_SEE_ALL), kind: "seeAll" });
		}
	}
	return out.map((c, i) => ({ ...c, setSize: out.length, posInSet: i + 1 }) as unknown as TreeItem);
}

/** The visible items in reading order: each project, then its children while it is expanded. */
export function buildItems(
	projects: readonly ProjectRef[],
	expanded: ReadonlySet<string>,
	nodes: Readonly<Record<string, NodeView | undefined>>,
	current: Session | null,
): TreeItem[] {
	const sorted = sortProjects(projects);
	const items: TreeItem[] = [];
	sorted.forEach((p, i) => {
		const open = expanded.has(p.id);
		items.push({
			kind: "project",
			id: projectItemId(p.id),
			projectId: p.id,
			label: p.name,
			level: 1,
			setSize: sorted.length,
			posInSet: i + 1,
			expanded: open,
			groupId: groupDomId(p.id),
		});
		if (open) items.push(...childrenOf(p.id, nodes[p.id], current));
	});
	return items;
}

/** The item that is the one tab stop: the one with focus, else the page's own session, else the first. */
export function tabStopId(
	items: readonly TreeItem[],
	focusedId: string | null,
	currentSessionId: string | null,
): string | null {
	if (focusedId !== null && items.some((i) => i.id === focusedId)) return focusedId;
	const current =
		currentSessionId === null
			? undefined
			: items.find((i) => i.kind === "session" && i.session.sessionId === currentSessionId);
	return (current ?? items[0])?.id ?? null;
}

export type TreeKey =
	| "ArrowDown"
	| "ArrowUp"
	| "ArrowRight"
	| "ArrowLeft"
	| "Home"
	| "End"
	| "Enter"
	| " ";

export const TREE_KEYS: ReadonlySet<string> = new Set([
	"ArrowDown",
	"ArrowUp",
	"ArrowRight",
	"ArrowLeft",
	"Home",
	"End",
	"Enter",
	" ",
]);

/** What a key does to the tree: move focus, open or close a node, or activate the item. At most one field is set. */
export interface KeyResult {
	focus?: string;
	/** A project id to expand. */
	expand?: string;
	/** A project id to collapse. */
	collapse?: string;
	/** An item id to open (a session) or press (Retry, See all). */
	activate?: string;
}

/** The WAI-ARIA tree keys over the visible items. Pure: the component applies the result. */
export function keyboardStep(
	items: readonly TreeItem[],
	focusedId: string | null,
	key: TreeKey,
): KeyResult {
	if (items.length === 0) return {};
	const index = focusedId === null ? -1 : items.findIndex((i) => i.id === focusedId);
	const item = index >= 0 ? items[index] : undefined;
	const first = items[0]?.id;
	const last = items[items.length - 1]?.id;
	switch (key) {
		case "ArrowDown":
			return { focus: index < 0 ? first : items[Math.min(index + 1, items.length - 1)]?.id };
		case "ArrowUp":
			return { focus: index < 0 ? first : items[Math.max(index - 1, 0)]?.id };
		case "Home":
			return { focus: first };
		case "End":
			return { focus: last };
		case "ArrowRight": {
			if (item?.kind !== "project") return {};
			if (!item.expanded) return { expand: item.projectId };
			const next = items[index + 1];
			return next && next.projectId === item.projectId ? { focus: next.id } : {};
		}
		case "ArrowLeft": {
			if (!item) return {};
			if (item.kind === "project") return item.expanded ? { collapse: item.projectId } : {};
			return { focus: projectItemId(item.projectId) };
		}
		case "Enter":
		case " ": {
			if (!item || item.kind === "note") return {};
			if (item.kind === "project") {
				return item.expanded ? { collapse: item.projectId } : { expand: item.projectId };
			}
			return { activate: item.id };
		}
	}
}

/** How long a typed prefix stays alive between keystrokes. */
export const TYPE_AHEAD_MS = 700;

export interface TypeAheadBuffer {
	text: string;
	at: number;
}

/** A printable key with no command modifier (a space only counts once a prefix is being typed). */
export function isTypeAheadKey(
	e: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
	buffer: TypeAheadBuffer,
	now: number,
): boolean {
	if (e.ctrlKey || e.metaKey || e.altKey) return false;
	if (e.key === " ") return buffer.text !== "" && now - buffer.at <= TYPE_AHEAD_MS;
	return e.key.length === 1;
}

export function extendBuffer(buffer: TypeAheadBuffer, char: string, now: number): TypeAheadBuffer {
	const live = buffer.text !== "" && now - buffer.at <= TYPE_AHEAD_MS;
	return { text: (live ? buffer.text : "") + char.toLowerCase(), at: now };
}

/**
 * The item whose name starts with what was typed. The search starts at the focused item (after it when one
 * letter is repeated, so pressing it again cycles) and wraps. Notes and actions aren't names.
 */
export function typeAheadTarget(
	items: readonly TreeItem[],
	focusedId: string | null,
	text: string,
): string | null {
	if (text === "") return null;
	const named = items.filter((i) => i.kind === "project" || i.kind === "session");
	if (named.length === 0) return null;
	const at = named.findIndex((i) => i.id === focusedId);
	const cycling = text.length > 1 && [...text].every((c) => c === text[0]);
	const prefix = cycling ? (text[0] as string) : text;
	const start = at < 0 ? 0 : cycling || text.length === 1 ? at + 1 : at;
	for (let step = 0; step < named.length; step++) {
		const candidate = named[(start + step) % named.length];
		if (candidate?.label.toLowerCase().startsWith(prefix)) return candidate.id;
	}
	return null;
}

/** The open node ids after opening `id`: the newest last, the oldest dropped past the cap. */
export function withExpanded(ids: readonly string[], id: string, cap: number): string[] {
	const next = ids.filter((x) => x !== id);
	next.push(id);
	return next.length > cap ? next.slice(next.length - cap) : next;
}

/** `rows` in the order `previous` lists their ids (new rows after, in their own order): rows hold still under the pointer. */
export function orderLike<T extends { sessionId: string }>(
	rows: readonly T[],
	previous: readonly string[],
): T[] {
	const rank = new Map(previous.map((id, i) => [id, i]));
	return rows
		.map((row, i) => ({ row, i }))
		.sort(
			(a, b) =>
				(rank.get(a.row.sessionId) ?? Number.MAX_SAFE_INTEGER) -
					(rank.get(b.row.sessionId) ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
		)
		.map(({ row }) => row);
}
