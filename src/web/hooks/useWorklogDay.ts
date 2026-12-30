/**
 * One day of the work log as the page drives it (AGEN-166): reading it, the editor, versions, conflicts and
 * deleting an edit. Mounted per date (`key={date}`), so nothing here carries over to another day. The decisions
 * are in `pages/worklog-edit-state.ts`; unsaved text is in `lib/worklog-draft.ts`.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
	WorklogDayView,
	WorklogVersionEntry,
	WorklogVersionView,
	WorklogWriteView,
} from "../../shared/analysis-worklog.js";
import { analysisApi } from "../lib/analysis-api.js";
import { WORKLOG, WORKLOG_EDIT } from "../lib/analysis-copy.js";
import {
	type WorklogDraft,
	changedDrafts,
	draftsRevision,
	dropDraft,
	isChanged,
	moveDraftTokens,
	readDraft,
	settleSavedDraft,
	subscribeDrafts,
	writeDraft,
} from "../lib/worklog-draft.js";
import {
	createDayOrder,
	editorCheck,
	isInUse,
	isOwnSave,
	newerLine,
	refusalCode,
	refusalText,
	removalVerdict,
	screenVersion,
	versionName,
	writeFailureText,
} from "../pages/worklog-edit-state.js";
import { WORKLOG_POLL_MS, shouldPollWorklog } from "../pages/worklog-view-state.js";

/** How often an open day is read again while the page is visible: its log can be removed from elsewhere. */
export const WORKLOG_REREAD_MS = 30_000;

/** Equal answers from the same server: nothing to draw. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface SaveConflict {
	/** The choice token to save over, from the day as it is now. */
	token: string | null;
	/** The version in use now; null when it may not be shown. */
	otherText: string | null;
	showOther: boolean;
}

/** A discard that needs a yes: each one loses changed text. */
export type DiscardAsk =
	| { kind: "cancel" | "mine" | "removed"; runId: string }
	| { kind: "draft"; runId: string }
	| { kind: "replace"; runId: string };

export interface DeleteAsk {
	editId: string;
	inUse: boolean;
	/** The choice token when the dialog was opened. */
	baseToken: string | null;
	hasDraft: boolean;
	/** Which edit this is, as the page names it. */
	name: string | null;
	busy: boolean;
	error: string | null;
}

export type FocusTarget = "heading" | "edit";

export interface UseWorklogDayOptions {
	date: string;
	/** Whose drafts these are. */
	tag: string;
	announce: (message: string) => void;
	/** A write or generation landed, or the day changed elsewhere: the list of days is out of date. */
	onDaysChanged: () => void;
	rereadMs?: number;
}

export function useWorklogDay({
	date,
	tag,
	announce,
	onDaysChanged,
	rereadMs = WORKLOG_REREAD_MS,
}: UseWorklogDayOptions) {
	const [view, setView] = useState<WorklogDayView | null>(null);
	const [opened, setOpened] = useState<WorklogVersionView | null>(null);
	const [editingRun, setEditingRun] = useState<string | null>(null);
	/** Edit was pressed while this log had unsaved text: continue it, or replace it. */
	const [offer, setOffer] = useState<string | null>(null);
	const [conflict, setConflict] = useState<SaveConflict | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [busy, setBusy] = useState(false);
	const [discardAsk, setDiscardAsk] = useState<DiscardAsk | null>(null);
	const [deleteAsk, setDeleteAsk] = useState<DeleteAsk | null>(null);
	const [focus, setFocus] = useState<{ target: FocusTarget; nonce: number } | null>(null);
	/** What the last write did, shown while the day still has the choice that write left. */
	const [written, setWritten] = useState<{ message: string; token: string | null } | null>(null);

	useSyncExternalStore(subscribeDrafts, draftsRevision, draftsRevision);

	const [order] = useState(createDayOrder);
	const alive = useRef(true);
	const inFlight = useRef(false);
	const seenNewer = useRef<string | null | undefined>(undefined);
	const seenStatus = useRef<string | null>(null);

	const moveFocus = useCallback((target: FocusTarget) => {
		setFocus((f) => ({ target, nonce: (f?.nonce ?? 0) + 1 }));
	}, []);

	const load = useCallback(async (): Promise<WorklogDayView | null> => {
		const ticket = order.begin(date);
		try {
			const res = await analysisApi.getWorklogDay(date);
			if (!alive.current || !ticket.claim(date)) return null;
			setView(res);
			setLoadError(null);
			return res;
		} catch (err) {
			if (alive.current && ticket.peek(date)) setLoadError(refusalText(err));
			return null;
		}
	}, [date, order]);

	/** A write's own answer: it beats every read begun before now. */
	const apply = useCallback(
		({ writtenToken, ...next }: WorklogWriteView) => {
			order.markApplied();
			if (alive.current) setView(next);
		},
		[order],
	);

	const viewRef = useRef(view);
	viewRef.current = view;
	const openedRef = useRef(opened);
	openedRef.current = opened;

	/**
	 * Reads what is open again, unasked. A failure or an equal answer changes nothing, and an equal answer doesn't
	 * claim its place in the order either, so it can't overtake a request the person is waiting on.
	 */
	const reread = useCallback(async () => {
		if (document.hidden || inFlight.current) return;
		const ticket = order.begin(date);
		const open = openedRef.current;
		const readDay = async () => {
			try {
				const res = await analysisApi.getWorklogDay(date);
				if (!alive.current || same(res, viewRef.current) || !ticket.claim(date)) return;
				setView(res);
				setLoadError(null);
				onDaysChanged();
			} catch {
				// The page keeps what it has; the next read tries again.
			}
		};
		const readOpened = async () => {
			if (open?.run.kind !== "run") return;
			const replace = (next: WorklogVersionView | null) =>
				setOpened((current) => (current === open ? next : current));
			try {
				const res = await analysisApi.getWorklogVersion(date, open.run.id, open.edit?.id ?? null);
				if (alive.current && !same(res, open)) replace(res);
			} catch (err) {
				const code = refusalCode(err);
				const gone = code === "worklog_version_gone" || code === "worklog_version_not_found";
				if (alive.current && gone) replace(null);
			}
		};
		await Promise.all([readDay(), readOpened()]);
	}, [date, order, onDaysChanged]);

	useEffect(() => {
		const again = () => void reread();
		const timer = setInterval(again, rereadMs);
		window.addEventListener("focus", again);
		document.addEventListener("visibilitychange", again);
		return () => {
			clearInterval(timer);
			window.removeEventListener("focus", again);
			document.removeEventListener("visibilitychange", again);
		};
	}, [reread, rereadMs]);

	useEffect(() => {
		alive.current = true;
		void load();
		return () => {
			alive.current = false;
		};
	}, [load]);

	const polling = shouldPollWorklog([], view);
	useEffect(() => {
		if (!polling) return;
		const timer = setInterval(() => {
			void load();
			onDaysChanged();
		}, WORKLOG_POLL_MS);
		return () => clearInterval(timer);
	}, [polling, load, onDaysChanged]);

	// What a screen reader hears when the log being written finishes, or a newer one turns up.
	useEffect(() => {
		if (!view) return;
		const status = view.latest?.status ?? null;
		const before = seenStatus.current;
		seenStatus.current = status;
		const line = newerLine(view);
		const key = view.newer ? `${view.newer.runId}:${view.newer.removed}` : null;
		const known = seenNewer.current;
		seenNewer.current = key;
		if (line && known !== undefined && key !== known) {
			announce(line.text);
			return;
		}
		if (before === null || before === status) return;
		// With a version chosen the finished log isn't the one shown; the newer-log line says so instead.
		if (status === "succeeded" && !view.choiceToken) announce(WORKLOG.logReady);
		if (status === "failed") announce(WORKLOG.logFailed);
	}, [view, announce]);

	// Removal: unchanged text goes with its log; changed text stays, to be copied only.
	useEffect(() => {
		if (!view) return;
		for (const runId of [editingRun, ...changedDrafts(tag, date).map((d) => d.runId)]) {
			if (runId === null) continue;
			const draft = readDraft(tag, date, runId);
			if (!draft) continue;
			const verdict = removalVerdict(draft, view);
			if (verdict === "drop") {
				dropDraft(tag, date, runId);
				if (runId === editingRun) {
					setEditingRun(null);
					setConflict(null);
					setSaveError(null);
				}
			} else if (verdict === "block" && !draft.removed) {
				writeDraft(tag, { ...draft, removed: true });
			}
		}
	}, [view, editingRun, tag, date]);

	// A conflict quotes the version in use; once that can't be shown, neither can the quote.
	useEffect(() => {
		if (!view || view.state === "log") return;
		setConflict((c) =>
			c && c.otherText !== null ? { ...c, otherText: null, showOther: false } : c,
		);
	}, [view]);

	// The opened version closes when it is no longer listed, was removed, or became the one in use.
	useEffect(() => {
		if (!view?.versions || opened?.run.kind !== "run") return;
		const runId = opened.run.id;
		const editId = opened.edit?.id ?? null;
		const entry = view.versions.find((v) => v.runId === runId && v.editId === editId);
		if (!entry || entry.removed || entry.inUse) setOpened(null);
	}, [view, opened]);

	const draft: WorklogDraft | null = editingRun ? readDraft(tag, date, editingRun) : null;
	const drafts = changedDrafts(tag, date);
	const shown = view ? screenVersion(view, opened) : null;

	/** The token the write left, or the day's when the write left none (a delete) or its answer was lost. */
	const succeeded = (message: string, next: WorklogDayView, token?: string | null) =>
		setWritten({ message, token: token ?? next.choiceToken ?? null });

	function closeEditor() {
		setEditingRun(null);
		setConflict(null);
		setSaveError(null);
	}

	function openEditor(runId: string) {
		setEditingRun(runId);
		setOffer(null);
		setConflict(null);
		setSaveError(null);
		setNotice(null);
		setWritten(null);
	}

	function beginFromScreen() {
		if (!view || !shown?.canEdit) return;
		writeDraft(tag, {
			date,
			runId: shown.runId,
			editId: shown.editId,
			baseToken: view.choiceToken ?? null,
			text: shown.editorText,
			original: shown.editorText,
			removed: false,
		});
		openEditor(shown.runId);
	}

	function startEdit() {
		if (!shown?.canEdit) return;
		const existing = readDraft(tag, date, shown.runId);
		if (existing && isChanged(existing)) setOffer(shown.runId);
		else beginFromScreen();
	}

	function type(text: string) {
		if (!editingRun) return;
		const current = readDraft(tag, date, editingRun);
		if (current) writeDraft(tag, { ...current, text });
		setSaveError(null);
	}

	function drop(runId: string, back: FocusTarget) {
		dropDraft(tag, date, runId);
		closeEditor();
		setOffer(null);
		moveFocus(back);
	}

	function cancel() {
		if (!draft) return closeEditor();
		if (isChanged(draft)) setDiscardAsk({ kind: "cancel", runId: draft.runId });
		else drop(draft.runId, "edit");
	}

	function confirmDiscard() {
		const ask = discardAsk;
		if (!ask) return;
		setDiscardAsk(null);
		if (ask.kind === "replace") {
			dropDraft(tag, date, ask.runId);
			beginFromScreen();
			return;
		}
		drop(ask.runId, ask.kind === "cancel" ? "edit" : "heading");
	}

	async function save(overToken?: string | null) {
		if (inFlight.current || !editingRun) return;
		const current = readDraft(tag, date, editingRun);
		if (!current || !editorCheck(current, false).canSave) return;
		const baseToken = overToken === undefined ? current.baseToken : overToken;
		const { runId, text } = current;
		inFlight.current = true;
		setSaving(true);
		setSaveError(null);
		setWritten(null);
		order.markApplied();

		// `written` is the token our own transaction left. Drafts follow only that, never the day's: another tab may
		// have moved the day on since. A lost answer leaves none, so they stay and conflict.
		const done = (next: WorklogDayView, written: string | null) => {
			settleSavedDraft(tag, date, runId, text, written ?? baseToken);
			if (written !== null) moveDraftTokens(tag, date, baseToken, written);
			onDaysChanged();
			announce(WORKLOG_EDIT.saved);
			if (!alive.current) return;
			closeEditor();
			setOpened(null);
			succeeded(WORKLOG_EDIT.saved, next, written);
			moveFocus("heading");
		};

		try {
			const res = await analysisApi.saveWorklogEdit(date, { runId, baseToken, text });
			apply(res);
			done(res, res.writtenToken);
		} catch (err) {
			const code = refusalCode(err);
			if (code === "worklog_version_conflict") {
				const now = await load();
				if (!now) setSaveError(WORKLOG_EDIT.saveFailed);
				else if (isOwnSave(now, current)) done(now, null);
				else if (alive.current) {
					setConflict({
						token: now.choiceToken ?? null,
						otherText: now.state === "log" ? (now.edit?.text ?? now.draftText ?? null) : null,
						showOther: false,
					});
				}
			} else if (code === "worklog_version_gone") {
				const latest = readDraft(tag, date, runId);
				if (latest) writeDraft(tag, { ...latest, removed: true });
				setConflict(null);
				await load();
				onDaysChanged();
			} else {
				setSaveError(writeFailureText(err, WORKLOG_EDIT.saveFailed));
			}
		} finally {
			inFlight.current = false;
			if (alive.current) setSaving(false);
		}
	}

	async function openVersion(entry: WorklogVersionEntry) {
		setNotice(null);
		setError(null);
		setWritten(null);
		if (entry.inUse) {
			setOpened(null);
			moveFocus("heading");
			return;
		}
		const ticket = order.begin(date);
		try {
			const res = await analysisApi.getWorklogVersion(date, entry.runId, entry.editId);
			if (!alive.current || !ticket.claim(date)) return;
			setOpened(res);
			moveFocus("heading");
		} catch (err) {
			if (!alive.current) return;
			if (refusalCode(err) === "worklog_version_not_found") {
				setNotice(WORKLOG_EDIT.changed);
				announce(WORKLOG_EDIT.changed);
				void load();
			} else {
				setError(writeFailureText(err, WORKLOG_EDIT.writeFailed));
			}
		}
	}

	function closeVersion() {
		setOpened(null);
		setWritten(null);
		moveFocus("heading");
	}

	async function choose(runId: string, editId: string | null) {
		if (inFlight.current || !view) return;
		const baseToken = view.choiceToken ?? null;
		inFlight.current = true;
		setBusy(true);
		setError(null);
		setNotice(null);
		setWritten(null);
		order.markApplied();

		const done = (next: WorklogDayView, written: string | null) => {
			if (written !== null) moveDraftTokens(tag, date, baseToken, written);
			onDaysChanged();
			announce(WORKLOG_EDIT.used);
			if (!alive.current) return;
			setOpened(null);
			succeeded(WORKLOG_EDIT.used, next, written);
			moveFocus("heading");
		};

		try {
			const res = await analysisApi.chooseWorklogVersion(date, { runId, editId, baseToken });
			apply(res);
			done(res, res.writtenToken);
		} catch (err) {
			const code = refusalCode(err);
			if (code === "worklog_version_conflict") {
				const now = await load();
				if (now && isInUse(now, runId, editId)) done(now, null);
				else if (alive.current) {
					setNotice(WORKLOG_EDIT.changed);
					announce(WORKLOG_EDIT.changed);
				}
			} else {
				setError(writeFailureText(err, WORKLOG_EDIT.writeFailed));
				void load();
			}
		} finally {
			inFlight.current = false;
			if (alive.current) setBusy(false);
		}
	}

	function askDelete() {
		if (!view || !shown?.editId) return;
		const fromIt = readDraft(tag, date, shown.runId);
		setNotice(null);
		setWritten(null);
		setDeleteAsk({
			editId: shown.editId,
			inUse: opened === null,
			baseToken: view.choiceToken ?? null,
			hasDraft: !!fromIt && isChanged(fromIt) && fromIt.editId === shown.editId,
			name: versionName(view.versions ?? [], shown.runId, shown.editId),
			busy: false,
			error: null,
		});
	}

	async function confirmDelete() {
		const ask = deleteAsk;
		if (!ask || inFlight.current) return;
		inFlight.current = true;
		setDeleteAsk({ ...ask, busy: true, error: null });
		order.markApplied();

		/** The dialog closes and the page says what happened; a refusal also rereads the day. */
		const close = (message: string) => {
			announce(message);
			if (!alive.current) return;
			setDeleteAsk(null);
			setOpened(null);
			moveFocus("heading");
		};

		try {
			const next = await analysisApi.deleteWorklogEdit(date, ask.editId, ask.baseToken);
			if (next.writtenToken !== null) {
				moveDraftTokens(tag, date, ask.baseToken, next.writtenToken);
			}
			apply(next);
			onDaysChanged();
			const message = ask.inUse ? WORKLOG_EDIT.deletedInUse : WORKLOG_EDIT.deleted;
			succeeded(message, next, next.writtenToken);
			close(message);
		} catch (err) {
			const code = refusalCode(err);
			const message =
				code === "worklog_version_not_found"
					? WORKLOG_EDIT.alreadyGone
					: code === "worklog_version_conflict"
						? WORKLOG_EDIT.changed
						: null;
			if (message) {
				await load();
				onDaysChanged();
				if (alive.current) setNotice(message);
				close(message);
			} else if (alive.current) {
				setDeleteAsk({
					...ask,
					busy: false,
					error: writeFailureText(err, WORKLOG_EDIT.writeFailed),
				});
			}
		} finally {
			inFlight.current = false;
		}
	}

	async function generate() {
		if (inFlight.current) return;
		inFlight.current = true;
		setBusy(true);
		setError(null);
		setWritten(null);
		try {
			await analysisApi.generateWorklogDay(date);
			announce(WORKLOG.generateStarted);
			order.markApplied();
			onDaysChanged();
			await load();
			if (alive.current) moveFocus("heading");
		} catch (err) {
			if (alive.current) setError(refusalText(err));
		} finally {
			inFlight.current = false;
			if (alive.current) setBusy(false);
		}
	}

	return {
		view,
		loadError,
		reload: load,
		error,
		notice,
		confirmation: written && (view?.choiceToken ?? null) === written.token ? written.message : null,
		busy,
		focus,
		moveFocus,
		// versions
		opened,
		shown,
		openVersion,
		closeVersion,
		choose,
		// the editor and unsaved text
		draft,
		drafts,
		offer,
		startEdit,
		continueDraft: openEditor,
		dismissOffer: () => setOffer(null),
		replaceDraft: () => offer && setDiscardAsk({ kind: "replace", runId: offer }),
		discardDraft: (runId: string) => setDiscardAsk({ kind: "draft", runId }),
		type,
		cancel,
		save: () => save(),
		saving,
		saveError,
		conflict,
		saveMine: () => conflict && save(conflict.token),
		showOther: () => setConflict((c) => (c ? { ...c, showOther: !c.showOther } : c)),
		discardMine: () => draft && setDiscardAsk({ kind: "mine", runId: draft.runId }),
		closeRemoved: () => draft && setDiscardAsk({ kind: "removed", runId: draft.runId }),
		discardAsk,
		confirmDiscard,
		dismissDiscard: () => setDiscardAsk(null),
		// deleting
		deleteAsk,
		askDelete,
		confirmDelete,
		cancelDelete: () => setDeleteAsk(null),
		generate,
	};
}

export type WorklogDayModel = ReturnType<typeof useWorklogDay>;
