/**
 * The logic of editing a day's log and of its versions, without React (AGEN-166). Words come from
 * `lib/analysis-copy.ts`; the server decides every write again.
 */
import {
	WORKLOG_EDIT_MAX_CHARS,
	type WorklogDayView,
	type WorklogRefusalCode,
	type WorklogVersionEntry,
	type WorklogVersionView,
} from "../../shared/analysis-worklog.js";
import { WORKLOG_EDIT, WORKLOG_REFUSAL_LABEL } from "../lib/analysis-copy.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { ApiError } from "../lib/api.js";
import { createRequestOrder } from "../lib/request-order.js";
import { type WorklogDraft, isChanged } from "../lib/worklog-draft.js";

/** The character count shows once the text is this close to the cap. */
export const COUNT_WITHIN = 4_000;

export function refusalCode(err: unknown): string | null {
	return err instanceof ApiError ? err.code : null;
}

const isWorklogCode = (code: string | null): code is WorklogRefusalCode =>
	code !== null && Object.hasOwn(WORKLOG_REFUSAL_LABEL, code);

/** What to say about a failed read. */
export function refusalText(err: unknown): string {
	const code = refusalCode(err);
	return isWorklogCode(code) ? WORKLOG_REFUSAL_LABEL[code] : plainErrorMessage(err);
}

/** What to say about a failed write: a known refusal, else `fallback`, never the server's code. */
export function writeFailureText(err: unknown, fallback: string): string {
	const code = refusalCode(err);
	if (code === "payload_too_large") return WORKLOG_REFUSAL_LABEL.worklog_text_too_long;
	return isWorklogCode(code) ? WORKLOG_REFUSAL_LABEL[code] : fallback;
}

export interface EditorCheck {
	canSave: boolean;
	/** Why Save won't act, or null. */
	reason: string | null;
	/** Set only near or over the cap. */
	count: string | null;
}

export function editorCheck(draft: WorklogDraft, saving: boolean): EditorCheck {
	const used = draft.text.length;
	const count =
		used > WORKLOG_EDIT_MAX_CHARS - COUNT_WITHIN
			? WORKLOG_EDIT.count(used, WORKLOG_EDIT_MAX_CHARS)
			: null;
	const reason =
		used > WORKLOG_EDIT_MAX_CHARS
			? WORKLOG_REFUSAL_LABEL.worklog_text_too_long
			: draft.text.trim() === ""
				? WORKLOG_EDIT.blank
				: !isChanged(draft)
					? WORKLOG_EDIT.unchanged
					: null;
	return { canSave: !saving && !draft.removed && reason === null, reason, count };
}

export function helpLines(team: boolean, fromGenerated: boolean): string[] {
	return [
		WORKLOG_EDIT.help,
		...(team ? [WORKLOG_EDIT.helpAdmin] : []),
		WORKLOG_EDIT.helpPasted,
		...(fromGenerated ? [WORKLOG_EDIT.helpBroken] : []),
	];
}

/** The text as the server stores it: LF line ends, no NUL, no lone surrogate. */
export function asStored(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replaceAll("\u0000", "␀")
		.replace(/\p{Surrogate}/gu, "�");
}

export function inUseEntry(view: WorklogDayView): WorklogVersionEntry | null {
	return view.versions?.find((v) => v.inUse) ?? null;
}

/** A conflict that is our own save arriving twice: the version in use is this log's edit with this text. */
export function isOwnSave(view: WorklogDayView, draft: WorklogDraft): boolean {
	return (
		view.state === "log" &&
		!!view.edit &&
		inUseEntry(view)?.runId === draft.runId &&
		view.edit.text === asStored(draft.text)
	);
}

/** Is this version already the one the person chose? A retried choice whose first answer was lost. */
export function isInUse(view: WorklogDayView, runId: string, editId: string | null): boolean {
	const entry = inUseEntry(view);
	return !!view.choiceToken && entry?.runId === runId && entry.editId === editId && !entry.removed;
}

/** The log a draft came from is listed as removed, or no longer listed. An older server says nothing. */
export function isLogRemoved(view: WorklogDayView, runId: string): boolean {
	if (!view.versions) return false;
	const log = view.versions.find((v) => v.runId === runId && v.editId === null);
	return !log || log.removed;
}

/** What a removal does to a draft: unchanged text goes, changed text stays and can only be copied. */
export function removalVerdict(
	draft: WorklogDraft,
	view: WorklogDayView,
): "keep" | "drop" | "block" {
	if (view.date !== draft.date) return "keep";
	if (!draft.removed && !isLogRemoved(view, draft.runId)) return "keep";
	return isChanged(draft) ? "block" : "drop";
}

export interface ScreenVersion {
	runId: string;
	editId: string | null;
	/** The saved text when the version is an edit. */
	editText: string | null;
	version: number | null;
	copyText: string;
	downloadText: string;
	canEdit: boolean;
	/** What an editor opens with. */
	editorText: string;
}

/**
 * The log on screen: the version opened from the list, else the one in use. Null when there is nothing to show.
 * Copy takes the plain text; Download keeps the escaped markdown of a generated log.
 */
export function screenVersion(
	view: WorklogDayView,
	opened: WorklogVersionView | null,
): ScreenVersion | null {
	const shown = opened ?? view;
	if (shown.run?.kind !== "run" || !shown.markdown) return null;
	const edit = shown.edit ?? null;
	const plain = shown.draftText ?? shown.markdown;
	return {
		runId: shown.run.id,
		editId: edit?.id ?? null,
		editText: edit?.text ?? null,
		version: edit?.version ?? null,
		copyText: edit ? edit.text : plain,
		downloadText: edit ? edit.text : shown.markdown,
		canEdit: shown.canEdit === true,
		editorText: edit ? edit.text : plain,
	};
}

/** The list is offered when there is something in it besides the log already on screen. */
export function showVersions(view: WorklogDayView): boolean {
	if (view.state !== "log" && view.state !== "tombstone") return false;
	const versions = view.versions ?? [];
	if (view.state === "tombstone") return versions.some((v) => !v.removed && !v.inUse);
	return versions.length > 1 || versions.some((v) => !v.inUse);
}

const whenFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export function versionTime(iso: string): string {
	const at = new Date(iso);
	return Number.isNaN(at.getTime()) ? iso : whenFormat.format(at);
}

/** When the log an edit came from was made, but only when the day has two logs to tell apart. */
function madeAt(versions: WorklogVersionEntry[], runId: string): string | null {
	const logs = versions.filter((v) => v.editId === null);
	const log = logs.find((v) => v.runId === runId);
	return logs.length > 1 && log ? log.createdAt : null;
}

/** One row of the version list: what it is, and when. */
export function versionRow(
	versions: WorklogVersionEntry[],
	entry: WorklogVersionEntry,
): { name: string; when: string } {
	const when = versionTime(entry.createdAt);
	if (entry.editId === null) return { name: WORKLOG_EDIT.generated, when };
	const made = madeAt(versions, entry.runId);
	if (made === null) return { name: WORKLOG_EDIT.editedByYou(entry.version ?? 0), when };
	// The log's date is already said, so a save on that day needs only its time.
	const saved = new Date(entry.createdAt);
	const sameDay = saved.toDateString() === new Date(made).toDateString();
	return {
		name: WORKLOG_EDIT.editedFrom(entry.version ?? 0, versionTime(made)),
		when: WORKLOG_EDIT.savedWhen(sameDay ? timeFormat.format(saved) : when),
	};
}

/** The name of one version, for the line above an opened one and for the delete dialog. */
export function versionName(
	versions: WorklogVersionEntry[],
	runId: string,
	editId: string | null,
): string | null {
	const entry = versions.find((v) => v.runId === runId && v.editId === editId);
	if (!entry) return null;
	const when = versionTime(entry.createdAt);
	if (entry.editId === null) return WORKLOG_EDIT.openedGenerated(when);
	const made = madeAt(versions, runId);
	return made === null
		? WORKLOG_EDIT.openedEdit(entry.version ?? 0, when)
		: WORKLOG_EDIT.openedEditFrom(entry.version ?? 0, versionTime(made), when);
}

export interface NewerLine {
	text: string;
	/** The newer log, when it can be viewed or chosen. */
	runId: string | null;
	/** The version in use was removed: offer to choose the newer one. */
	choose: boolean;
}

export function newerLine(view: WorklogDayView, versionOpen = false): NewerLine | null {
	const newer = view.newer;
	const gone = view.state === "tombstone";
	// Reading an older version, the person needs no nudge; on a hidden day the new log is the way out.
	if (!newer || (versionOpen && !gone)) return null;
	if (newer.removed) return { text: WORKLOG_EDIT.newerGone, runId: null, choose: false };
	return {
		text: gone ? WORKLOG_EDIT.newReady : WORKLOG_EDIT.newer,
		runId: newer.runId,
		choose: gone,
	};
}

export function deleteDialogLines(
	inUse: boolean,
	hasDraft: boolean,
	name: string | null = null,
): string[] {
	return [
		...(name ? [`${name}.`] : []),
		...(inUse ? [WORKLOG_EDIT.deleteInUse] : []),
		WORKLOG_EDIT.deleteBody,
		...(hasDraft ? [WORKLOG_EDIT.deleteDraft] : []),
	];
}

/** Said beside Generate once a version has been chosen: a new log won't replace it. */
export function staysInUseLine(view: WorklogDayView): string | null {
	if (!view.choiceToken) return null;
	return view.edit ? WORKLOG_EDIT.staysInUse : WORKLOG_EDIT.chosenStaysInUse;
}

/**
 * Which answers about one day may be applied: only for the date on screen, and in applied order. Call
 * `markApplied` on a change of date and around every write, so a poll begun earlier can't put the old version back.
 */
export function createDayOrder() {
	const order = createRequestOrder();
	return {
		begin(date: string) {
			const ticket = order.begin();
			return {
				claim: (selected: string) => selected === date && ticket.claim(),
				peek: (selected: string) => selected === date && ticket.peek(),
			};
		},
		markApplied: () => order.markApplied(),
	};
}
