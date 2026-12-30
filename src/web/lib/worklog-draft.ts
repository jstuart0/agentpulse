/**
 * Unsaved work-log text (AGEN-166), in page memory only: it survives switching day, tab or page, and is never
 * written to browser storage, where withdrawing consent couldn't reach it. One draft per viewer, date and log,
 * so text can't move from one log to another. Sign-out reloads the page, which drops them all.
 */

export interface WorklogDraft {
	date: string;
	runId: string;
	/** The version the editor opened from: an edit, or null for the generated log. */
	editId: string | null;
	/** The choice token the text was opened against; sent with the save. */
	baseToken: string | null;
	text: string;
	/** What the editor opened with: equal text means nothing to keep. */
	original: string;
	/** The log it came from was removed: the text can be copied, not saved. */
	removed: boolean;
}

const drafts = new Map<string, WorklogDraft>();
const listeners = new Set<() => void>();
let revision = 0;
let warning = false;

const keyOf = (tag: string, date: string, runId: string) => `${tag}|${date}|${runId}`;

export const isChanged = (draft: WorklogDraft): boolean => draft.text !== draft.original;

function warnOnLeave(event: BeforeUnloadEvent): void {
	event.preventDefault();
	event.returnValue = "";
}

/** The browser asks before a reload or close only while some text would be lost. */
function syncLeaveWarning(): void {
	const wanted = [...drafts.values()].some(isChanged);
	if (wanted === warning || typeof window === "undefined" || !window.addEventListener) return;
	warning = wanted;
	if (wanted) window.addEventListener("beforeunload", warnOnLeave);
	else window.removeEventListener("beforeunload", warnOnLeave);
}

function changed(): void {
	revision++;
	syncLeaveWarning();
	for (const listener of listeners) listener();
}

export function subscribeDrafts(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export const draftsRevision = (): number => revision;

export function readDraft(tag: string, date: string, runId: string): WorklogDraft | null {
	return drafts.get(keyOf(tag, date, runId)) ?? null;
}

export function writeDraft(tag: string, draft: WorklogDraft): void {
	drafts.set(keyOf(tag, draft.date, draft.runId), draft);
	changed();
}

export function dropDraft(tag: string, date: string, runId: string): void {
	if (drafts.delete(keyOf(tag, date, runId))) changed();
}

/** This viewer's drafts that hold changed text, for one date or for all of them. */
export function changedDrafts(tag: string, date?: string): WorklogDraft[] {
	const prefix = date === undefined ? `${tag}|` : `${tag}|${date}|`;
	return [...drafts]
		.filter(([key, draft]) => key.startsWith(prefix) && isChanged(draft))
		.map(([, draft]) => draft);
}

/**
 * After this tab's own write replaced the token `from` with `to`, its other drafts of the day follow, so a person
 * doesn't conflict with themselves. A draft opened against any other token is left to conflict.
 */
export function moveDraftTokens(
	tag: string,
	date: string,
	from: string | null,
	to: string | null,
): void {
	if (from === to) return;
	const prefix = `${tag}|${date}|`;
	for (const [key, draft] of drafts) {
		if (key.startsWith(prefix) && draft.baseToken === from) {
			drafts.set(key, { ...draft, baseToken: to });
		}
	}
	changed();
}

/** A save of `sent` landed: the draft goes, unless more was typed since, which stays unsaved on the new token. */
export function settleSavedDraft(
	tag: string,
	date: string,
	runId: string,
	sent: string,
	token: string | null,
): void {
	const draft = readDraft(tag, date, runId);
	if (!draft) return;
	if (draft.text === sent) dropDraft(tag, date, runId);
	else writeDraft(tag, { ...draft, original: sent, baseToken: token });
}

export function _resetWorklogDraftsForTests(): void {
	drafts.clear();
	changed();
}
