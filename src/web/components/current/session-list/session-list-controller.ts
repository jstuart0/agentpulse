import type { Session } from "../../../../shared/types.js";
import { plainErrorMessage } from "../../../lib/api-errors.js";
import type { Membership } from "../../../lib/live-membership.js";
import { createRequestOrder } from "../../../lib/request-order.js";
import { groupOf, statusOf } from "./session-list-model.js";

/**
 * The state behind the session list beside session pages: three bounded card reads (waiting, error, recent) and
 * the stats read, plus the page's own session fetched by id. Plain TypeScript, no React, so the stale-answer rules
 * can be driven in tests with reads that answer when the test says so.
 *
 * Stale answers (a generation, not key equality): every change of key, back to an earlier one too, starts a new
 * generation, clears the rows and asks the four reads again. A response applies only if it was asked in the
 * generation that is live, so an old A can't land after A, B, A. Within one generation each read has one
 * `createRequestOrder()`, never reset, so overlapping refreshes apply in applied order.
 */
export type ReadName = "waiting" | "error" | "recent" | "stats" | "current";
export const LIST_READS: ReadonlyArray<Exclude<ReadName, "current">> = [
	"waiting",
	"error",
	"recent",
	"stats",
];

export interface ReadState<T> {
	status: "loading" | "ready" | "failed";
	value: T | null;
	/** A plain sentence; only set while `status` is failed. */
	error: string | null;
}

export interface StatsRead {
	truncated: boolean;
}

export interface Fetchers {
	waiting: () => Promise<Session[]>;
	error: () => Promise<Session[]>;
	recent: () => Promise<Session[]>;
	stats: () => Promise<StatsRead>;
}

export interface ListSnapshot {
	key: string | null;
	generation: number;
	waiting: ReadState<Session[]>;
	error: ReadState<Session[]>;
	recent: ReadState<Session[]>;
	stats: ReadState<StatsRead>;
	current: ReadState<Session>;
}

const IDLE = <T>(): ReadState<T> => ({ status: "loading", value: null, error: null });

function emptySnapshot(key: string | null, generation: number): ListSnapshot {
	return {
		key,
		generation,
		waiting: IDLE(),
		error: IDLE(),
		recent: IDLE(),
		stats: IDLE(),
		current: IDLE(),
	};
}

/** How long a burst of live changes waits before the affected reads are asked again. */
export const LIVE_REFRESH_MS = 500;

export interface ControllerOptions {
	/** Test seam: schedule and cancel a timer. */
	setTimer?: (fn: () => void, ms: number) => () => void;
}

/** What the controller needs to know about the view to keep live rows honest. */
export interface ListRules {
	/** Whether a live row belongs in the owner and machine scope; absent means every row does. */
	membership?: (session: Session) => Membership;
	/** A search is active: a row whose searched words changed can't be judged here, so it is read again. */
	searching?: boolean;
}

/** The words the server's search matches on that a card row carries. */
const SEARCHED_FIELDS = ["displayName", "cwd", "currentTask", "notes"] as const;

export interface SessionListController {
	getSnapshot(): ListSnapshot;
	subscribe(listener: () => void): () => void;
	/** A new key starts a new generation (even one seen before): rows clear and the four reads go out. The same key is a no-op. */
	setKey(key: string | null, fetchers: Fetchers | null, rules?: ListRules): void;
	/** The page's own session: fetched by id, replaced when the id changes, cleared with null. */
	setCurrent(id: string | null, load: ((id: string) => Promise<Session>) | null): void;
	/** Asks the reads again without clearing anything. */
	refresh(names?: readonly ReadName[]): void;
	/**
	 * A live row (socket): known rows are re-classified in place, or dropped when they left the scope; an unknown or
	 * changed one schedules a debounced re-read. A read already in flight when the row lands is outdated by it.
	 */
	applyLive(session: Session): void;
	/** Drops a row the server says is gone, from every read; reads in flight are outdated and asked again. */
	forget(sessionId: string): void;
	dispose(): void;
}

function replaceRow(rows: Session[] | null, session: Session): Session[] | null {
	if (!rows || !rows.some((r) => r.sessionId === session.sessionId)) return rows;
	return rows.map((r) => (r.sessionId === session.sessionId ? session : r));
}

export function createSessionListController(
	options: ControllerOptions = {},
): SessionListController {
	const setTimer =
		options.setTimer ??
		((fn, ms) => {
			const id = setTimeout(fn, ms);
			return () => clearTimeout(id);
		});
	let snapshot = emptySnapshot(null, 0);
	let fetchers: Fetchers | null = null;
	let currentFetch: ((id: string) => Promise<Session>) | null = null;
	let currentId: string | null = null;
	let currentToken = 0;
	const listeners = new Set<() => void>();
	const orders = {
		waiting: createRequestOrder(),
		error: createRequestOrder(),
		recent: createRequestOrder(),
		stats: createRequestOrder(),
		current: createRequestOrder(),
	};
	let pending = new Set<ReadName>();
	let cancelTimer: (() => void) | null = null;
	let rules: ListRules = {};
	const inFlight: Record<ReadName, number> = {
		waiting: 0,
		error: 0,
		recent: 0,
		stats: 0,
		current: 0,
	};

	/** Reads asked and not yet answered are older than whatever the page just applied by hand: drop them, ask again. */
	function outdateInFlight(names: Iterable<ReadName>): Set<ReadName> {
		const again = new Set<ReadName>();
		for (const name of names) {
			if (inFlight[name] === 0) continue;
			orders[name].markApplied();
			again.add(name);
		}
		return again;
	}

	function publish(next: ListSnapshot) {
		snapshot = next;
		for (const listener of [...listeners]) listener();
	}

	function setRead<N extends ReadName>(name: N, state: ListSnapshot[N]) {
		publish({ ...snapshot, [name]: state });
	}

	async function run(name: Exclude<ReadName, "current">, silent: boolean) {
		const asked = fetchers;
		if (!asked) return;
		const generation = snapshot.generation;
		const ticket = orders[name].begin();
		if (!silent) setRead(name, IDLE() as never);
		inFlight[name] += 1;
		try {
			const value = await asked[name]();
			if (generation !== snapshot.generation || !ticket.claim()) return;
			setRead(name, { status: "ready", value, error: null } as never);
		} catch (err) {
			// An old generation's failure shows nothing; neither does one an applied answer has overtaken.
			if (generation !== snapshot.generation || !ticket.peek()) return;
			const had = snapshot[name].value;
			// A quiet refresh that fails keeps what is on screen; the next reconcile tries again.
			if (silent && had !== null) return;
			setRead(name, { status: "failed", value: null, error: plainErrorMessage(err) } as never);
		} finally {
			inFlight[name] -= 1;
		}
	}

	async function runCurrent(silent: boolean) {
		const load = currentFetch;
		const id = currentId;
		if (!load || id === null) return;
		const token = currentToken;
		const generation = snapshot.generation;
		const ticket = orders.current.begin();
		inFlight.current += 1;
		try {
			const value = await load(id);
			if (token !== currentToken || generation !== snapshot.generation || !ticket.claim()) return;
			setRead("current", { status: "ready", value, error: null });
		} catch (err) {
			if (token !== currentToken || generation !== snapshot.generation || !ticket.peek()) return;
			if (silent && snapshot.current.value !== null) return;
			setRead("current", { status: "failed", value: null, error: plainErrorMessage(err) });
		} finally {
			inFlight.current -= 1;
		}
	}

	function schedule(names: Iterable<ReadName>) {
		for (const n of names) pending.add(n);
		if (cancelTimer) cancelTimer();
		cancelTimer = setTimer(() => {
			cancelTimer = null;
			const due = pending;
			pending = new Set();
			controller.refresh([...due]);
		}, LIVE_REFRESH_MS);
	}

	const controller: SessionListController = {
		getSnapshot: () => snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setKey(key, next, nextRules = {}) {
			rules = nextRules;
			if (key === snapshot.key && next === fetchers) return;
			if (key === snapshot.key) {
				fetchers = next;
				return;
			}
			if (cancelTimer) cancelTimer();
			cancelTimer = null;
			pending = new Set();
			fetchers = next;
			publish(emptySnapshot(key, snapshot.generation + 1));
			if (!next || key === null) return;
			for (const name of LIST_READS) void run(name, false);
			void runCurrent(false);
		},
		setCurrent(id, load) {
			if (id === currentId && load === currentFetch) return;
			const changed = id !== currentId;
			currentId = id;
			currentFetch = load;
			if (!changed) return;
			currentToken += 1;
			setRead("current", IDLE());
			void runCurrent(false);
		},
		refresh(names = [...LIST_READS, "current"]) {
			if (!fetchers) return;
			for (const name of names) {
				if (name === "current") void runCurrent(true);
				else void run(name, true);
			}
		},
		applyLive(session) {
			const matches = (r: Session) => r.sessionId === session.sessionId;
			const held = LIST_READS.filter(
				(name): name is "waiting" | "error" | "recent" =>
					name !== "stats" && (snapshot[name].value ?? []).some(matches),
			);
			const heldRow =
				held.length > 0 ? snapshot[held[0] as "waiting"].value?.find(matches) : undefined;
			const isCurrent = snapshot.current.value?.sessionId === session.sessionId;
			const before = heldRow ?? (isCurrent ? snapshot.current.value : null);
			const left = rules.membership?.(session) === "out";
			const place = (rows: Session[] | null) =>
				left ? (rows ? rows.filter((r) => !matches(r)) : rows) : replaceRow(rows, session);
			const next: ListSnapshot = {
				...snapshot,
				waiting: { ...snapshot.waiting, value: place(snapshot.waiting.value) },
				error: { ...snapshot.error, value: place(snapshot.error.value) },
				recent: { ...snapshot.recent, value: place(snapshot.recent.value) },
				current:
					isCurrent && snapshot.current.value
						? { ...snapshot.current, value: session }
						: snapshot.current,
			};
			if (before) publish(next);
			if (!fetchers) return;
			const touched = outdateInFlight([...held, ...(isCurrent ? (["current"] as const) : [])]);
			// A row that isn't ours and isn't shown changes nothing here.
			if (!before && left) return;
			const now = statusOf(session);
			const was = before ? statusOf(before) : null;
			const searchMoved =
				rules.searching === true &&
				heldRow !== undefined &&
				SEARCHED_FIELDS.some((f) => heldRow[f] !== session[f]);
			const leftView = left && held.length > 0;
			// The same state in a row we already hold is a refresh of its words, done above.
			if (before && was === now && !leftView && !searchMoved) {
				if (touched.size > 0) schedule(touched);
				return;
			}
			touched.add("stats");
			touched.add("recent");
			if (leftView || searchMoved) {
				// It may no longer belong (or a name it now has may match): every read could change.
				touched.add("waiting");
				touched.add("error");
			}
			for (const status of [was, now]) {
				if (status === "waiting" || status === "error") touched.add(status);
			}
			// A row leaving or entering Needs you may make room for, or need, a row beyond the limit.
			if (groupOf(now) === "needs" || (was && groupOf(was) === "needs")) {
				touched.add("waiting");
				touched.add("error");
			}
			schedule(touched);
		},
		forget(sessionId) {
			const drop = (rows: Session[] | null) =>
				rows ? rows.filter((r) => r.sessionId !== sessionId) : rows;
			const names = (["waiting", "error", "recent"] as const).filter((name) =>
				snapshot[name].value?.some((r) => r.sessionId === sessionId),
			);
			publish({
				...snapshot,
				waiting: { ...snapshot.waiting, value: drop(snapshot.waiting.value) },
				error: { ...snapshot.error, value: drop(snapshot.error.value) },
				recent: { ...snapshot.recent, value: drop(snapshot.recent.value) },
			});
			if (!fetchers) return;
			// An answer asked before the deletion may still hold the row; and a bounded read may now have room.
			const touched = outdateInFlight(["waiting", "error", "recent"]);
			for (const name of names) touched.add(name);
			if (touched.size > 0) {
				touched.add("stats");
				schedule(touched);
			}
		},
		dispose() {
			if (cancelTimer) cancelTimer();
			cancelTimer = null;
			listeners.clear();
			fetchers = null;
			currentFetch = null;
		},
	};
	return controller;
}
