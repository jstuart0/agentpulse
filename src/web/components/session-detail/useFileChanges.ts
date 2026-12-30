/**
 * AGEN-183: what the Changes tab has read, and when it reads again. One controller per session shown; a
 * disposed one ignores every answer, so a late reply for another session can't land.
 *
 * The live-refresh rule: a newer edit row on the page, or a reconnect, asks for a refresh of the first
 * page, after a quiet moment or a longest wait, one at a time. The page is applied at once when the reader
 * is at rest and held behind "Show new changes" when not. No timer of its own polls.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { FileChangeIndex } from "../../../shared/file-changes.js";
import { busyWaitMs } from "../../lib/busy.js";
import { type FileChangesApi, fileChangesApi } from "../../lib/file-changes-api.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import {
	type ChangeList,
	EDIT_BATCH,
	type EditDetail,
	type OlderResult,
	appendOlder,
	applyRefresh,
	buildSections,
	editsPastLoaded,
	fromPage,
	promptCount,
	rekeyOpen,
	sameList,
} from "./file-changes-view.js";

export const REFRESH_QUIET_MS = 1_500;
export const REFRESH_MAX_WAIT_MS = 10_000;
/** A failed refresh isn't retried sooner than this: the page's own reload interval. */
export const REFRESH_RETRY_MS = 10_000;

export interface FileChangesClock {
	now(): number;
	set(run: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const realClock: FileChangesClock = {
	now: () => Date.now(),
	set: (run, ms) => setTimeout(run, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface FileChangesState {
	phase: "loading" | "error" | "ready";
	list: ChangeList | null;
	/** A newer page is waiting for "Show new changes". */
	held: boolean;
	refreshFailed: boolean;
	older: "idle" | "loading" | "failed";
	open: ReadonlySet<string>;
	details: ReadonlyMap<number, EditDetail>;
	pending: ReadonlySet<number>;
	failed: ReadonlySet<number>;
}

export const INITIAL_STATE: FileChangesState = {
	phase: "loading",
	list: null,
	held: false,
	refreshFailed: false,
	older: "idle",
	open: new Set(),
	details: new Map(),
	pending: new Set(),
	failed: new Set(),
};

interface ControllerDeps {
	sessionId: string;
	api: FileChangesApi;
	clock: FileChangesClock;
	/** Scrolled to the top, with focus outside the list. */
	atRest(): boolean;
	changed(state: FileChangesState): void;
}

export function createFileChangesController(deps: ControllerDeps) {
	const { sessionId, api, clock } = deps;
	let state = INITIAL_STATE;
	let disposed = false;
	let heldPage: FileChangeIndex | null = null;
	let timer: unknown = null;
	let waitingSince: number | null = null;
	let reading = false;
	let again = false;
	let failedAt = 0;
	let newestSeen = 0;
	let connectedAt: number | null = null;
	/** Edits whose content has been asked for, and those the server left out of an answer. */
	const wanted = new Set<number>();
	const deferred = new Set<number>();

	function update(patch: Partial<FileChangesState>) {
		if (disposed) return;
		state = { ...state, ...patch };
		deps.changed(state);
	}

	const rows = () => (state.list ? buildSections(state.list).flatMap((s) => s.files) : []);
	const rowOf = (key: string) => rows().find((row) => row.key === key);

	async function fetchWanted() {
		const missing = [...wanted].filter(
			(id) =>
				!state.details.has(id) &&
				!state.pending.has(id) &&
				!state.failed.has(id) &&
				!deferred.has(id),
		);
		if (missing.length === 0) return;
		update({ pending: new Set([...state.pending, ...missing]) });
		for (let i = 0; i < missing.length; i += EDIT_BATCH) {
			const ids = missing.slice(i, i + EDIT_BATCH);
			const pending = () => new Set([...state.pending].filter((id) => !ids.includes(id)));
			try {
				const answer = await api.getDetail(sessionId, ids);
				if (disposed) return;
				const details = new Map(state.details);
				for (const edit of answer.edits) details.set(edit.eventId, edit);
				for (const id of answer.notFound) details.set(id, "gone");
				for (const id of answer.notReturned) deferred.add(id);
				update({ details, pending: pending() });
			} catch {
				if (disposed) return;
				update({ failed: new Set([...state.failed, ...ids]), pending: pending() });
			}
		}
	}

	/** An open file has its first edits asked for, including ones a newer page brought. */
	function fillOpen() {
		for (const key of state.open) {
			for (const id of rowOf(key)?.editIds.slice(0, EDIT_BATCH) ?? []) wanted.add(id);
		}
		void fetchWanted();
	}

	function setList(list: ChangeList) {
		const open = state.list
			? rekeyOpen(state.open, buildSections(state.list), buildSections(list))
			: state.open;
		update({ list, open, phase: "ready" });
		fillOpen();
	}

	function offer(page: FileChangeIndex) {
		if (!state.list) return setList(fromPage(page));
		const next = applyRefresh(state.list, page);
		const nothing = sameList(next, state.list);
		if (!nothing && state.open.size === 0 && deps.atRest()) setList(next);
		else if (!nothing) {
			heldPage = page;
			update({ held: true });
			return;
		}
		heldPage = null;
		update({ held: false });
	}

	/** A request that arrived while this one ran starts the next wait. */
	function finished() {
		reading = false;
		if (again) {
			again = false;
			schedule();
		}
	}

	function schedule(notBefore = 0) {
		if (disposed) return;
		if (reading) {
			again = true;
			return;
		}
		const now = clock.now();
		waitingSince ??= now;
		const quiet = Math.min(now + REFRESH_QUIET_MS, waitingSince + REFRESH_MAX_WAIT_MS);
		if (timer !== null) clock.clear(timer);
		timer = clock.set(() => void refresh(), Math.max(quiet, notBefore) - now);
	}

	async function refresh() {
		timer = null;
		waitingSince = null;
		if (disposed || reading) return;
		reading = true;
		try {
			const page = await api.getIndex(sessionId);
			if (disposed) return;
			update({ refreshFailed: false });
			offer(page);
		} catch {
			if (disposed) return;
			failedAt = clock.now();
			update({ refreshFailed: true, phase: state.list ? "ready" : "error" });
		}
		finished();
	}

	/** The first read. A busy server is asked once more after the time it states. */
	async function load(retriesBusy = true) {
		reading = true;
		update({ phase: "loading" });
		try {
			const page = await api.getIndex(sessionId);
			if (disposed) return;
			setList(fromPage(page));
		} catch (err) {
			if (disposed) return;
			const wait = retriesBusy ? busyWaitMs(err) : null;
			if (wait !== null) {
				timer = clock.set(() => {
					timer = null;
					void load(false);
				}, wait);
				return;
			}
			update({ phase: "error" });
		}
		finished();
	}

	return {
		start(newestEditId: number, lastConnectedAt: number | null) {
			newestSeen = newestEditId;
			connectedAt = lastConnectedAt;
			void load();
		},
		dispose() {
			disposed = true;
			if (timer !== null) clock.clear(timer);
		},
		retry() {
			if (!reading) void load();
		},
		editRow(newestEditId: number) {
			if (newestEditId <= newestSeen) return;
			newestSeen = newestEditId;
			schedule();
		},
		connected(lastConnectedAt: number | null) {
			if (lastConnectedAt === null || lastConnectedAt === connectedAt) return;
			const first = connectedAt === null;
			connectedAt = lastConnectedAt;
			if (!first) schedule();
		},
		/** The page read the session again: the moment to retry a refresh that failed. */
		pageReloaded() {
			if (state.refreshFailed && timer === null) schedule(failedAt + REFRESH_RETRY_MS);
		},
		showNew() {
			if (!heldPage || !state.list) return;
			const page = heldPage;
			heldPage = null;
			update({ held: false });
			setList(applyRefresh(state.list, page));
		},
		/** Resolves to what the page added, or null when nothing was applied. */
		async loadOlder(): Promise<OlderResult | null> {
			const before = state.list?.nextBeforeId;
			if (before === null || before === undefined || state.older === "loading") return null;
			update({ older: "loading" });
			try {
				const page = await api.getIndex(sessionId, before);
				if (disposed) return null;
				update({ older: "idle" });
				// A refresh replaced the list meanwhile: this page no longer joins onto it.
				if (!state.list || state.list.nextBeforeId !== before) return null;
				const had = { prompts: promptCount(state.list), edits: state.list.edits.length };
				setList(appendOlder(state.list, page));
				return {
					prompts: promptCount(state.list) - had.prompts,
					edits: state.list.edits.length - had.edits,
					more: state.list.nextBeforeId !== null,
				};
			} catch {
				update({ older: "failed" });
				return null;
			}
		},
		toggle(key: string) {
			const open = new Set(state.open);
			if (!open.delete(key)) {
				open.add(key);
				const ids = rowOf(key)?.editIds ?? [];
				update({ failed: new Set([...state.failed].filter((id) => !ids.includes(id))) });
			}
			update({ open });
			fillOpen();
		},
		/** The gap starting at the named edit, or else what follows the last loaded one. */
		showMoreEdits(key: string, from?: number) {
			const ids = rowOf(key)?.editIds ?? [];
			let left: number[];
			if (from === undefined) left = editsPastLoaded(ids, state.details);
			else {
				// A gap ends at the next loaded edit: its button names no more than that.
				const rest = ids.slice(Math.max(ids.indexOf(from), 0));
				const end = rest.findIndex((id) => state.details.has(id));
				left = end === -1 ? rest : rest.slice(0, end);
			}
			for (const id of left.slice(0, EDIT_BATCH)) {
				deferred.delete(id);
				wanted.add(id);
			}
			void fetchWanted();
		},
		retryDetails(key: string) {
			const ids = rowOf(key)?.editIds ?? [];
			update({ failed: new Set([...state.failed].filter((id) => !ids.includes(id))) });
			void fetchWanted();
		},
	};
}

export type FileChangesController = ReturnType<typeof createFileChangesController>;

export interface FileChangesInput {
	sessionId: string;
	/** A continued session keeps no edits, so nothing is asked for. */
	fork: boolean;
	/** The newest finished edit call on the page. */
	newestEditId: number;
	/** Changes identity each time the page reads the session again. */
	reloadToken: unknown;
	atRest?: () => boolean;
	api?: FileChangesApi;
	clock?: FileChangesClock;
}

export type FileChangesActions = Pick<
	FileChangesController,
	"retry" | "showNew" | "loadOlder" | "toggle" | "showMoreEdits" | "retryDetails"
>;

export function useFileChanges(input: FileChangesInput): {
	state: FileChangesState;
	actions: FileChangesActions;
} {
	const { sessionId, fork, newestEditId, reloadToken } = input;
	const lastConnectedAt = useConnectionStore((s) => s.lastConnectedAt);
	const [shown, setShown] = useState({ sessionId, state: INITIAL_STATE });
	const controller = useRef<FileChangesController | null>(null);
	const latest = useRef(input);
	latest.current = input;

	useEffect(() => {
		if (fork) return;
		const mine = createFileChangesController({
			sessionId,
			api: latest.current.api ?? fileChangesApi,
			clock: latest.current.clock ?? realClock,
			atRest: () => latest.current.atRest?.() ?? true,
			changed: (state) => setShown({ sessionId, state }),
		});
		controller.current = mine;
		setShown({ sessionId, state: INITIAL_STATE });
		mine.start(latest.current.newestEditId, useConnectionStore.getState().lastConnectedAt);
		return () => {
			mine.dispose();
			controller.current = null;
		};
	}, [sessionId, fork]);

	useEffect(() => controller.current?.editRow(newestEditId), [newestEditId]);
	useEffect(() => controller.current?.connected(lastConnectedAt), [lastConnectedAt]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `reloadToken` is the trigger
	useEffect(() => controller.current?.pageReloaded(), [reloadToken]);

	const actions = useMemo<FileChangesActions>(
		() => ({
			retry: () => controller.current?.retry(),
			showNew: () => controller.current?.showNew(),
			loadOlder: async () => (await controller.current?.loadOlder()) ?? null,
			toggle: (key) => controller.current?.toggle(key),
			showMoreEdits: (key, from) => controller.current?.showMoreEdits(key, from),
			retryDetails: (key) => controller.current?.retryDetails(key),
		}),
		[],
	);

	return { state: shown.sessionId === sessionId ? shown.state : INITIAL_STATE, actions };
}
