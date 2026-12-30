import { parseStoredTimestamp } from "../../../../shared/timestamp.js";
import type { Session } from "../../../../shared/types.js";
import { plainErrorMessage } from "../../../lib/api-errors.js";
import type { Membership } from "../../../lib/live-membership.js";
import { createRequestOrder } from "../../../lib/request-order.js";
import { LIVE_REFRESH_MS } from "../session-list/session-list-controller.js";
import { MAX_EXPANDED } from "./list-mode.js";
import { type NodeView, type ProjectRef, withExpanded } from "./session-tree-model.js";

/**
 * The state behind the project tree: the project list, the sessions of each expanded node and the page's own
 * session. Plain TypeScript, no React, so the freshness rules can be driven in tests with reads that answer
 * when the test says so. They are the session list's rules (Phase 4):
 *  - every change of key, back to an earlier one too, is a new generation: rows clear and the reads go out again,
 *    and an answer applies only if it was asked in the generation that is live;
 *  - within a generation each node has one request order, never reset: a response is dropped if one that started
 *    later was already applied;
 *  - live rows re-classify known rows in place; an unknown row for an open node, or a row that moved project,
 *    re-reads the affected node after a quiet moment;
 *  - a quiet refresh that fails keeps what is on screen.
 */
export interface NodeRead {
	rows: Session[];
	/** Every session of the project in any state: says only that there are more than the rows. */
	total: number;
}

export interface TreeLoaders {
	projects: () => Promise<ProjectRef[]>;
	node: (projectId: string) => Promise<NodeRead>;
}

export interface NodeState extends NodeView {
	error: string | null;
}

export interface ProjectsState {
	status: "loading" | "ready" | "failed";
	value: ProjectRef[] | null;
	error: string | null;
}

export interface TreeSnapshot {
	key: string | null;
	generation: number;
	projects: ProjectsState;
	/** Only nodes that have been opened in this generation. */
	nodes: Readonly<Record<string, NodeState | undefined>>;
	/** Nodes the viewer opened, oldest opened first. Only these are remembered. */
	expanded: readonly string[];
	/** The page's own project, opened for display only: never in `expanded`, so never written down. */
	autoOpened: string | null;
	current: Session | null;
}

const LOADING_NODE: NodeState = { status: "loading", rows: null, total: null, error: null };

export interface TreeControllerOptions {
	/** The open nodes the viewer left open last time (oldest first). */
	expanded?: readonly string[];
	/** Test seam: schedule and cancel a timer. */
	setTimer?: (fn: () => void, ms: number) => () => void;
}

export interface SessionTreeController {
	getSnapshot(): TreeSnapshot;
	subscribe(listener: () => void): () => void;
	/** A new key starts a new generation (even one seen before). The same key is a no-op. `expanded` replaces the open nodes (a different viewer's choice). */
	setKey(
		key: string | null,
		loaders: TreeLoaders | null,
		expanded?: readonly string[],
		membership?: (session: Session) => Membership,
	): void;
	expand(projectId: string): void;
	collapse(projectId: string): void;
	/** The page's own session: its project is shown open once per session (not remembered) and its row is always shown there. */
	setCurrent(id: string | null, load: ((id: string) => Promise<Session>) | null): void;
	/** Asks the projects and every open node again, without clearing anything. */
	refresh(): void;
	refreshNode(projectId: string): void;
	applyLive(session: Session): void;
	forget(sessionId: string): void;
	dispose(): void;
}

function emptySnapshot(
	key: string | null,
	generation: number,
	expanded: readonly string[],
): TreeSnapshot {
	return {
		key,
		generation,
		projects: { status: "loading", value: null, error: null },
		nodes: {},
		expanded,
		autoOpened: null,
		current: null,
	};
}

/** Whether a session newer than every loaded row would belong in a full node (so a re-read is worth it). */
function belowTheCut(node: NodeState, session: Session): boolean {
	const rows = node.rows;
	if (!rows || rows.length === 0 || node.total === null || node.total <= rows.length) return false;
	const at = parseStoredTimestamp(session.lastActivityAt);
	const times = rows
		.map((r) => parseStoredTimestamp(r.lastActivityAt))
		.filter((t): t is number => t !== null);
	if (at === null || times.length === 0) return false;
	return at < Math.min(...times);
}

export function createSessionTreeController(
	options: TreeControllerOptions = {},
): SessionTreeController {
	const setTimer =
		options.setTimer ??
		((fn, ms) => {
			const id = setTimeout(fn, ms);
			return () => clearTimeout(id);
		});
	let snapshot = emptySnapshot(null, 0, withCap(options.expanded ?? []));
	let loaders: TreeLoaders | null = null;
	let currentFetch: ((id: string) => Promise<Session>) | null = null;
	let currentId: string | null = null;
	let currentToken = 0;
	let autoOpenedFor: string | null = null;
	const listeners = new Set<() => void>();
	let projectsOrder = createRequestOrder();
	let currentOrder = createRequestOrder();
	let nodeOrders = new Map<string, ReturnType<typeof createRequestOrder>>();
	let pending = new Set<string>();
	let pendingCurrent = false;
	let cancelTimer: (() => void) | null = null;
	let membership: ((session: Session) => Membership) | undefined;
	const nodeInFlight = new Map<string, number>();
	let currentInFlight = 0;

	/** Open nodes asked and not yet answered are older than what the page just applied by hand: drop them, ask again. */
	function outdateNodes(ids: Iterable<string>): Set<string> {
		const again = new Set<string>();
		for (const id of ids) {
			if ((nodeInFlight.get(id) ?? 0) === 0) continue;
			orderFor(id).markApplied();
			again.add(id);
		}
		return again;
	}

	/** Every node on screen open: the viewer's own, and the page's project shown open for now. */
	function openIds(): string[] {
		const auto = snapshot.autoOpened;
		return auto !== null && !snapshot.expanded.includes(auto)
			? [...snapshot.expanded, auto]
			: [...snapshot.expanded];
	}

	function withCap(ids: readonly string[]): string[] {
		return ids.length > MAX_EXPANDED ? ids.slice(ids.length - MAX_EXPANDED) : [...ids];
	}

	function publish(next: TreeSnapshot) {
		snapshot = next;
		for (const listener of [...listeners]) listener();
	}

	function setNode(projectId: string, state: NodeState | undefined) {
		const nodes = { ...snapshot.nodes };
		if (state === undefined) delete nodes[projectId];
		else nodes[projectId] = state;
		publish({ ...snapshot, nodes });
	}

	function orderFor(projectId: string) {
		let order = nodeOrders.get(projectId);
		if (!order) {
			order = createRequestOrder();
			nodeOrders.set(projectId, order);
		}
		return order;
	}

	async function loadProjects(silent: boolean) {
		const asked = loaders;
		if (!asked) return;
		const generation = snapshot.generation;
		const ticket = projectsOrder.begin();
		if (!silent)
			publish({ ...snapshot, projects: { status: "loading", value: null, error: null } });
		try {
			const value = await asked.projects();
			if (generation !== snapshot.generation || !ticket.claim()) return;
			const known = new Set(value.map((p) => p.id));
			// An open node whose project is gone isn't an open node any more.
			const expanded = snapshot.expanded.filter((id) => known.has(id));
			const autoOpened =
				snapshot.autoOpened !== null && known.has(snapshot.autoOpened) ? snapshot.autoOpened : null;
			const nodes = Object.fromEntries(
				Object.entries(snapshot.nodes).filter(([id]) => known.has(id)),
			);
			publish({
				...snapshot,
				projects: { status: "ready", value, error: null },
				expanded,
				autoOpened,
				nodes,
			});
		} catch (err) {
			if (generation !== snapshot.generation || !ticket.peek()) return;
			if (silent && snapshot.projects.value !== null) return;
			publish({
				...snapshot,
				projects: { status: "failed", value: null, error: plainErrorMessage(err) },
			});
		}
	}

	async function loadNode(projectId: string, silent: boolean) {
		const asked = loaders;
		if (!asked) return;
		const generation = snapshot.generation;
		const ticket = orderFor(projectId).begin();
		const had = snapshot.nodes[projectId];
		if (!silent || !had)
			setNode(projectId, had?.rows ? { ...had, status: "loading" } : LOADING_NODE);
		nodeInFlight.set(projectId, (nodeInFlight.get(projectId) ?? 0) + 1);
		try {
			const read = await asked.node(projectId);
			if (generation !== snapshot.generation || !ticket.claim()) return;
			setNode(projectId, { status: "ready", rows: read.rows, total: read.total, error: null });
		} catch (err) {
			if (generation !== snapshot.generation || !ticket.peek()) return;
			const now = snapshot.nodes[projectId];
			// A quiet refresh, or one over rows already shown, that fails keeps them; the next reconcile tries again.
			if (now?.rows) {
				if (now.status === "loading") setNode(projectId, { ...now, status: "ready" });
				return;
			}
			setNode(projectId, {
				status: "failed",
				rows: null,
				total: null,
				error: plainErrorMessage(err),
			});
		} finally {
			nodeInFlight.set(projectId, (nodeInFlight.get(projectId) ?? 1) - 1);
		}
	}

	async function loadCurrent(silent: boolean) {
		const load = currentFetch;
		const id = currentId;
		if (!load || id === null) return;
		const token = currentToken;
		const generation = snapshot.generation;
		const ticket = currentOrder.begin();
		currentInFlight += 1;
		try {
			const value = await load(id);
			if (token !== currentToken || generation !== snapshot.generation || !ticket.claim()) return;
			publish({ ...snapshot, current: value });
			openCurrentProject(value);
		} catch {
			// The page's own row is a courtesy: a failure shows nothing, the next reconcile tries again.
			void silent;
		} finally {
			currentInFlight -= 1;
		}
	}

	function openCurrentProject(session: Session) {
		if (autoOpenedFor === session.sessionId) return;
		autoOpenedFor = session.sessionId;
		const home = session.projectId;
		if (!home || snapshot.expanded.includes(home)) return;
		// Shown open, not remembered: only the viewer's own toggles reach `expanded`.
		publish({ ...snapshot, autoOpened: home });
		void loadNode(home, snapshot.nodes[home] !== undefined);
	}

	function schedule(ids: Iterable<string>) {
		for (const id of ids) pending.add(id);
		if (cancelTimer) cancelTimer();
		cancelTimer = setTimer(() => {
			cancelTimer = null;
			const due = pending;
			pending = new Set();
			for (const id of due) {
				if (openIds().includes(id)) void loadNode(id, true);
			}
			if (pendingCurrent) {
				pendingCurrent = false;
				void loadCurrent(true);
			}
		}, LIVE_REFRESH_MS);
	}

	const controller: SessionTreeController = {
		getSnapshot: () => snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setKey(key, next, expanded, nextMembership) {
			membership = nextMembership;
			if (key === snapshot.key && next === loaders) return;
			if (key === snapshot.key) {
				loaders = next;
				return;
			}
			if (cancelTimer) cancelTimer();
			cancelTimer = null;
			pending = new Set();
			pendingCurrent = false;
			nodeOrders = new Map();
			projectsOrder = createRequestOrder();
			currentOrder = createRequestOrder();
			loaders = next;
			autoOpenedFor = null;
			publish(
				emptySnapshot(
					key,
					snapshot.generation + 1,
					expanded ? withCap(expanded) : snapshot.expanded,
				),
			);
			if (!next || key === null) return;
			void loadProjects(false);
			for (const id of snapshot.expanded) void loadNode(id, false);
			void loadCurrent(false);
		},
		expand(projectId) {
			if (snapshot.expanded.includes(projectId)) return;
			const expanded = withExpanded(snapshot.expanded, projectId, MAX_EXPANDED);
			// Opening the page's own project by hand makes it the viewer's own choice.
			publish({
				...snapshot,
				expanded,
				autoOpened: snapshot.autoOpened === projectId ? null : snapshot.autoOpened,
			});
			// A node closed earlier shows what it had and reads again quietly; a new one shows loading.
			void loadNode(projectId, snapshot.nodes[projectId] !== undefined);
		},
		collapse(projectId) {
			if (snapshot.autoOpened === projectId && !snapshot.expanded.includes(projectId)) {
				publish({ ...snapshot, autoOpened: null });
				return;
			}
			if (!snapshot.expanded.includes(projectId)) return;
			publish({ ...snapshot, expanded: snapshot.expanded.filter((id) => id !== projectId) });
		},
		setCurrent(id, load) {
			if (id === currentId && load === currentFetch) return;
			const changed = id !== currentId;
			currentId = id;
			currentFetch = load;
			if (!changed) return;
			currentToken += 1;
			publish({ ...snapshot, current: null, autoOpened: null });
			void loadCurrent(false);
		},
		refresh() {
			if (!loaders) return;
			void loadProjects(true);
			for (const id of openIds()) void loadNode(id, true);
			void loadCurrent(true);
		},
		refreshNode(projectId) {
			if (loaders) void loadNode(projectId, snapshot.nodes[projectId] !== undefined);
		},
		applyLive(session) {
			let known = false;
			const moved = new Set<string>();
			const replaced = new Set<string>();
			const left = membership?.(session) === "out";
			const nodes: Record<string, NodeState | undefined> = { ...snapshot.nodes };
			for (const [id, node] of Object.entries(snapshot.nodes)) {
				if (!node?.rows?.some((r) => r.sessionId === session.sessionId)) continue;
				known = true;
				if (!left && (session.projectId ?? null) === id) {
					replaced.add(id);
					nodes[id] = {
						...node,
						rows: node.rows.map((r) => (r.sessionId === session.sessionId ? session : r)),
					};
				} else {
					// It left this project or the scope: drop it here, read both ends again.
					nodes[id] = { ...node, rows: node.rows.filter((r) => r.sessionId !== session.sessionId) };
					moved.add(id);
				}
			}
			const isCurrent = snapshot.current?.sessionId === session.sessionId;
			const current = isCurrent ? session : snapshot.current;
			if (known || current !== snapshot.current) publish({ ...snapshot, nodes, current });
			if (!loaders) return;
			const again = outdateNodes([...replaced, ...moved]);
			if (isCurrent && currentInFlight > 0) {
				currentOrder.markApplied();
				pendingCurrent = true;
			}
			for (const id of again) moved.add(id);
			const home = session.projectId ?? null;
			const homeNode = home === null ? undefined : snapshot.nodes[home];
			const unknownInOpenNode =
				!left &&
				home !== null &&
				openIds().includes(home) &&
				homeNode?.rows != null &&
				!homeNode.rows.some((r) => r.sessionId === session.sessionId) &&
				!belowTheCut(homeNode, session);
			if (unknownInOpenNode) moved.add(home as string);
			if (moved.size > 0) {
				if (home !== null && !left) moved.add(home);
				schedule(moved);
			} else if (pendingCurrent) {
				schedule([]);
			}
		},
		forget(sessionId) {
			const held: string[] = [];
			const nodes: Record<string, NodeState | undefined> = {};
			for (const [id, node] of Object.entries(snapshot.nodes)) {
				if (node?.rows?.some((r) => r.sessionId === sessionId)) held.push(id);
				nodes[id] = node?.rows
					? { ...node, rows: node.rows.filter((r) => r.sessionId !== sessionId) }
					: node;
			}
			publish({
				...snapshot,
				nodes,
				current: snapshot.current?.sessionId === sessionId ? null : snapshot.current,
			});
			if (!loaders) return;
			// An answer asked before the deletion may still hold the row; a node that lost one may have another to show.
			const touched = outdateNodes(Object.keys(snapshot.nodes));
			for (const id of held) touched.add(id);
			if (currentInFlight > 0) currentOrder.markApplied();
			if (touched.size > 0) schedule(touched);
		},
		dispose() {
			if (cancelTimer) cancelTimer();
			cancelTimer = null;
			listeners.clear();
			loaders = null;
			currentFetch = null;
		},
	};
	return controller;
}
