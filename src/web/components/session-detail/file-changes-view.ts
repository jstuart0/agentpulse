/**
 * AGEN-183: what the Changes tab shows, worked out without React: merging pages, the live-refresh rule,
 * the sections and rows, the expanded file's lines, and every sentence.
 */
import {
	type CellOp,
	type FileChangeDetailEdit,
	type FileChangeEdit,
	type FileChangeIndex,
	type FileChangePrompt,
	type FileChangeSummary,
	type PromptGroup,
	type RecordedFileChange,
	groupByPrompt,
} from "../../../shared/file-changes.js";
import {
	DEFAULT_DIFF_STEPS,
	type DiffBudget,
	type DiffLine,
	ONLY_FINAL_BREAK,
	lineDiff,
	onlyFinalBreakDiffers,
} from "../../../shared/line-diff.js";
import { visibleText } from "../../lib/visible-text.js";
import { TOO_DIFFERENT } from "./DiffLines.js";

// ── sentences ────────────────────────────────────────────────────────────────

export const COPY = {
	caveat:
		"Shows edits the agent's hooks reported from its edit tools. Changes from shell commands, formatters, git or by hand aren't recorded.",
	codex: "Codex edits appear only when Codex's own hooks report them.",
	managedCodex:
		"AgentPulse doesn't keep diffs for managed Codex sessions. Edits from before it was taken over may appear below.",
	fork: "Edits in this continued session aren't shown here. If tool details are on, the session's owner can see them in the Activity tab's Progress view.",
	opencode:
		"An OpenCode edit that was stopped may be listed here, and edits after an image-only prompt appear under the prompt before it.",
	copilot: "Copilot doesn't always report a failed edit, so one may be listed here.",
	loading: "Loading changes…",
	loadFailed: "Couldn't load these changes.",
	tryAgain: "Try again",
	refreshFailed: "Couldn't refresh. Showing earlier results.",
	showNew: "Show new changes",
	newAvailable: "New changes available.",
	loadOlder: "Load older",
	loadingOlder: "Loading older…",
	quietStretch: "No edits in that stretch. Load older to keep looking.",
	olderFailed: "Couldn't load older changes.",
	noneLatest: "No recorded edits in the latest activity.",
	noneAtAll: "No recorded edits in this session.",
	end: "That's the start of this session's recorded activity.",
	noText: "Prompt with no text",
	furtherBack: "The prompt for these edits is further back. Load older to see it.",
	beforeFirst: "Before the first recorded prompt",
	noneConfirmed: "No file changes confirmed.",
	noPath: "Path not recorded",
	gone: "This edit is no longer stored.",
	masked: "Some text was masked before it was stored",
	cut: "Part of this edit wasn't kept",
	everywhere: "Replaced everywhere in the file; counted once",
	maskedSame: "The difference is in masked text",
	deleted: "File deleted",
	showMoreLines: "Show more lines",
} as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface SupportSubject {
	agentType: string;
	managed: boolean;
	fork: boolean;
}

/** What isn't recorded: the caveat, plus at most one sentence about this kind of session. */
export function supportNotes(subject: SupportSubject): string[] {
	if (subject.fork) return [COPY.fork];
	if (subject.agentType === "opencode") return [COPY.caveat, COPY.opencode];
	if (subject.agentType === "copilot_cli") return [COPY.caveat, COPY.copilot];
	if (subject.agentType !== "codex_cli") return [COPY.caveat];
	return [COPY.caveat, subject.managed ? COPY.managedCodex : COPY.codex];
}

/** What one "Load older" brought, and whether there is still more to read. */
export interface OlderResult {
	prompts: number;
	edits: number;
	more: boolean;
}

export const foundNothingYet = (found: OlderResult) =>
	found.prompts === 0 && found.edits === 0 && found.more;

export function olderAnnouncement(found: OlderResult): string {
	if (foundNothingYet(found)) return COPY.quietStretch;
	if (found.prompts > 0) return `Added ${plural(found.prompts, "prompt")}.`;
	if (found.edits > 0) return `Added ${plural(found.edits, "edit")}.`;
	return "No more prompts with edits found.";
}

export const showMoreEditsLabel = (count: number) => `Show ${plural(count, "more edit")}`;

const CELL_WORDS: Record<CellOp, string> = {
	added: "Notebook cell added",
	deleted: "Notebook cell deleted",
	replaced: "Notebook cell replaced",
};

// ── paths ────────────────────────────────────────────────────────────────────

/** Shortened against the working directory, only at a separator and never when the path holds `..`. */
export function shortPath(path: string, cwd: string | null | undefined): string {
	if (!cwd || /(^|[/\\])\.\.([/\\]|$)/.test(path)) return path;
	const base = cwd.replace(/[/\\]+$/, "");
	const next = path.charAt(base.length);
	if (base && path.startsWith(base) && (next === "/" || next === "\\")) {
		return path.slice(base.length + 1) || path;
	}
	return path;
}

export function displayPath(path: string | null, cwd: string | null | undefined): string {
	return path === null ? COPY.noPath : visibleText(shortPath(path, cwd));
}

// ── the loaded list ──────────────────────────────────────────────────────────

export interface ChangeList {
	/** Both ascending by event id. */
	prompts: FileChangePrompt[];
	edits: FileChangeEdit[];
	/** The next older page holds rows below this; null when the start has been read. */
	nextBeforeId: number | null;
}

export function fromPage(page: FileChangeIndex): ChangeList {
	return { prompts: page.prompts, edits: page.edits, nextBeforeId: page.nextBeforeId };
}

function union<T extends { eventId: number }>(older: readonly T[], newer: readonly T[]): T[] {
	const byId = new Map<number, T>();
	for (const row of older) byId.set(row.eventId, row);
	for (const row of newer) byId.set(row.eventId, row);
	return [...byId.values()].sort((a, b) => a.eventId - b.eventId);
}

export function appendOlder(list: ChangeList, page: FileChangeIndex): ChangeList {
	return {
		prompts: union(page.prompts, list.prompts),
		edits: union(page.edits, list.edits),
		nextBeforeId: page.nextBeforeId,
	};
}

/**
 * A fresh first page covers ids from its cursor up. If that reaches the newest row already loaded the two
 * ranges meet: the page replaces everything from its cursor up and older rows stay. Otherwise there may be
 * a gap, so the page replaces the list.
 */
export function applyRefresh(list: ChangeList, page: FileChangeIndex): ChangeList {
	const from = page.nextBeforeId ?? 0;
	const top = Math.max(list.prompts.at(-1)?.eventId ?? 0, list.edits.at(-1)?.eventId ?? 0);
	if (from > top) return fromPage(page);
	const below = (row: { eventId: number }) => row.eventId < from;
	const lower = Math.min(list.nextBeforeId ?? 0, from);
	return {
		prompts: union(list.prompts.filter(below), page.prompts),
		edits: union(list.edits.filter(below), page.edits),
		nextBeforeId: lower === 0 ? null : lower,
	};
}

export function sameList(a: ChangeList, b: ChangeList): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

// ── sections and rows ────────────────────────────────────────────────────────

export interface FileRow {
	/** Prompt and path: what an open file is remembered by. */
	key: string;
	/** Null when not recorded. */
	path: string | null;
	movedTo?: string;
	/** Applied edits that touched this file, oldest first. */
	editIds: number[];
	/** Shown on the row, after the path. */
	counts: string;
	/** The same, in words, for the row's accessible name. */
	spoken: string;
}

export interface PromptSection {
	key: string;
	/** Null for edits from before the first loaded prompt. */
	prompt: FileChangePrompt | null;
	/** `3 files · +24 −6 · 1 whole file written`, or null with no file to show. */
	summary: string | null;
	noneConfirmed: boolean;
	bucketLines: string[];
	files: FileRow[];
}

type Group = PromptGroup<FileChangePrompt, FileChangeEdit, FileChangeSummary>;

interface Counts {
	added: number;
	removed: number;
	writtenLines: number | null;
	/** True when an edit of lines was among them, so "+0 −0" means something. */
	compared: boolean;
	uncounted: boolean;
	deleted: boolean;
	/** True when some count is "all removed, all added" rather than a comparison. */
	inexact: boolean;
	cells: Set<CellOp>;
}

function countsOf(files: readonly FileChangeSummary[]): Counts {
	const counts: Counts = {
		added: 0,
		removed: 0,
		writtenLines: null,
		compared: false,
		uncounted: false,
		deleted: false,
		inexact: false,
		cells: new Set(),
	};
	for (const file of files) {
		if (file.cell) counts.cells.add(file.cell);
		if (file.writtenLines !== undefined) {
			counts.writtenLines = (counts.writtenLines ?? 0) + file.writtenLines;
		} else if (file.op === "delete") counts.deleted = true;
		// A cell has no earlier content recorded, so there is nothing to count against.
		else if (file.op === "notebook") continue;
		// "+0 -0" reads as nothing changed. Opening the file says what did.
		else if (file.added === 0 && file.removed === 0) continue;
		else if (file.added === null || file.removed === null) counts.uncounted = true;
		else {
			counts.compared = true;
			counts.inexact ||= !file.exact;
			counts.added += file.added;
			counts.removed += file.removed;
		}
	}
	return counts;
}

const lineCounts = (counts: Counts) =>
	`${counts.inexact ? "about " : ""}+${counts.added} \u2212${counts.removed}`;

function countWords(counts: Counts, edits: number): { shown: string; spoken: string } {
	const shown = [plural(edits, "edit")];
	const spoken = [plural(edits, "edit")];
	if (counts.compared) {
		shown.push(lineCounts(counts));
		const about = counts.inexact ? "about " : "";
		spoken.push(`${about}${plural(counts.added, "line")} added`, `${counts.removed} removed`);
	}
	const more: string[] = [...counts.cells].map((cell) => CELL_WORDS[cell]);
	if (counts.writtenLines !== null) more.push(`${plural(counts.writtenLines, "line")} written`);
	if (counts.deleted) more.push("file deleted");
	if (counts.uncounted) more.push("line counts not worked out");
	return { shown: [...shown, ...more].join(" · "), spoken: [...spoken, ...more].join(", ") };
}

export function fileRowName(row: FileRow, cwd: string | null | undefined): string {
	const moved = row.movedTo ? `, moved to ${displayPath(row.movedTo, cwd)}` : "";
	return `${displayPath(row.path, cwd)}${moved}, ${row.spoken}`;
}

function bucketLines(edits: readonly FileChangeEdit[]): string[] {
	let failed = 0;
	let unconfirmed = 0;
	let tooLarge = 0;
	let unreadable = 0;
	for (const edit of edits) {
		if (edit.result === "failed") failed++;
		else if (edit.result === "unconfirmed") unconfirmed++;
		else if (edit.content === "too_large") tooLarge++;
		else if (edit.content !== "recorded") unreadable++;
	}
	const lines: string[] = [];
	if (failed) lines.push(`${plural(failed, "edit")} failed.`);
	if (unconfirmed) {
		lines.push(
			unconfirmed === 1
				? "1 edit's result wasn't recorded."
				: `${unconfirmed} edits' results weren't recorded.`,
		);
	}
	if (tooLarge) {
		lines.push(
			`${plural(tooLarge, "edit")} too large to read; ${tooLarge === 1 ? "file" : "files"} not shown.`,
		);
	}
	if (unreadable) {
		lines.push(
			unreadable === 1
				? "1 edit was recorded, but its details can't be shown."
				: `${unreadable} edits were recorded, but their details can't be shown.`,
		);
	}
	return lines;
}

const fileKey = (promptId: number | null, path: string | null, firstEditId: number) =>
	JSON.stringify([promptId, path, path === null ? firstEditId : 0]);

function fileRows(group: Group): FileRow[] {
	const promptId = group.prompt?.eventId ?? null;
	// One call naming a path twice is one edit of that file.
	const taken = new Set<string>();
	return group.files.map((file) => {
		const editIds = [...new Set(file.changes.map((c) => c.edit.eventId))];
		let key = fileKey(promptId, file.path, editIds[0] as number);
		while (taken.has(key)) key += "+";
		taken.add(key);
		const words = countWords(countsOf(file.changes.map((c) => c.file)), editIds.length);
		const movedTo = file.changes.flatMap((c) => c.file.movedTo ?? []).at(-1);
		return {
			key,
			path: file.path,
			...(movedTo === undefined ? {} : { movedTo }),
			editIds,
			counts: words.shown,
			spoken: words.spoken,
		};
	});
}

function summaryOf(group: Group, files: readonly FileRow[]): string | null {
	if (files.length === 0) return null;
	const all = countsOf(group.files.flatMap((f) => f.changes.map((c) => c.file)));
	const parts = [plural(files.length, "file")];
	if (all.compared) parts.push(lineCounts(all));
	const written = group.files.filter((f) =>
		f.changes.some(
			(c) => c.file.writtenLines !== undefined && (c.file.op === "write" || c.file.op === "create"),
		),
	).length;
	if (written) parts.push(`${plural(written, "whole file")} written`);
	if (all.uncounted) parts.push("some lines not counted");
	return parts.join(" · ");
}

/** Newest prompt first. A prompt is listed when it has at least one edit row of any kind. */
export function buildSections(list: ChangeList): PromptSection[] {
	return groupByPrompt<FileChangePrompt, FileChangeSummary, FileChangeEdit>(
		list.prompts,
		list.edits,
	)
		.filter((group) => group.edits.length > 0)
		.reverse()
		.map((group) => {
			const files = fileRows(group);
			return {
				key: String(group.prompt?.eventId ?? "earlier"),
				prompt: group.prompt,
				summary: summaryOf(group, files),
				noneConfirmed: group.edits.every((edit) => edit.result !== "applied"),
				bucketLines: bucketLines(group.edits),
				files,
			};
		});
}

export function promptText(prompt: FileChangePrompt): string {
	const text = prompt.excerpt?.replace(/[\r\n\t]+/g, " ").trim();
	if (!text) return COPY.noText;
	return `${visibleText(text)}${prompt.excerptCut ? "…" : ""}`;
}

export function promptCount(list: ChangeList): number {
	return buildSections(list).filter((s) => s.prompt !== null).length;
}

/**
 * Open files are remembered by prompt and path. When a later page reveals that edits belong to an earlier
 * prompt, the open file moves there with them.
 */
export function rekeyOpen(
	open: ReadonlySet<string>,
	before: readonly PromptSection[],
	after: readonly PromptSection[],
): Set<string> {
	const rows = (sections: readonly PromptSection[]) => sections.flatMap((s) => s.files);
	const next = new Set<string>();
	const afterRows = rows(after);
	const afterKeys = new Set(afterRows.map((r) => r.key));
	for (const key of open) {
		if (afterKeys.has(key)) {
			next.add(key);
			continue;
		}
		const old = rows(before).find((r) => r.key === key);
		if (!old) continue;
		const moved = afterRows.find(
			(r) => r.path === old.path && r.editIds.some((id) => old.editIds.includes(id)),
		);
		if (moved) next.add(moved.key);
	}
	return next;
}

// ── the expanded file ────────────────────────────────────────────────────────

/** A detail answer's edit, or the server's word that it has none. */
export type EditDetail = FileChangeDetailEdit | "gone";

export const FIRST_LINE_LIMIT = 200;
export const MORE_LINES_STEP = 400;

export interface DrawnEdit {
	eventId: number;
	/** "Edit 1 of 2", or null for a file with one edit. */
	heading: string | null;
	notes: string[];
	blocks: { note: string | null; lines: DiffLine[] }[];
	/** Stands for a run of edits that aren't loaded, between or before ones that are. */
	missing?: { from: number; button: string };
}

/** The place of a gap in an open file: what isn't loaded there, and the offer to load it. */
function gapEntry(from: number, first: number, last: number): DrawnEdit {
	const offered = Math.min(last, first + EDIT_BATCH - 1);
	return {
		eventId: from,
		heading: null,
		notes: [
			first === last ? `Edit ${first} isn't loaded.` : `Edits ${first} to ${last} aren't loaded.`,
		],
		blocks: [],
		missing: {
			from,
			button: first === offered ? `Load edit ${first}` : `Load edits ${first} to ${offered}`,
		},
	};
}

/** The edits after the last loaded one that aren't loaded: what "Show more edits" would fetch. */
export function editsPastLoaded(
	editIds: readonly number[],
	details: ReadonlyMap<number, EditDetail>,
): number[] {
	let end = editIds.length;
	while (end > 0 && !details.has(editIds[end - 1] as number)) end--;
	return editIds.slice(end);
}

function sameFile(change: RecordedFileChange, path: string | null): boolean {
	return change.path === path;
}

/**
 * The loaded edits of one file, in order, as lines. One diff budget covers them all, so a file with very
 * many edits can't hold the page.
 */
export function drawFile(
	row: Pick<FileRow, "path" | "editIds">,
	details: ReadonlyMap<number, EditDetail>,
	budget: DiffBudget = { steps: DEFAULT_DIFF_STEPS },
): DrawnEdit[] {
	const total = row.editIds.length;
	const drawn: DrawnEdit[] = [];
	// Where the current run of unloaded edits began, if one is open.
	let gapAt: number | null = null;
	row.editIds.forEach((eventId, index) => {
		const detail = details.get(eventId);
		if (detail === undefined) {
			gapAt ??= index;
			return;
		}
		if (gapAt !== null) drawn.push(gapEntry(row.editIds[gapAt] as number, gapAt + 1, index));
		gapAt = null;
		const edit: DrawnEdit = {
			eventId,
			heading: total > 1 ? `Edit ${index + 1} of ${total}` : null,
			notes: [],
			blocks: [],
		};
		drawn.push(edit);
		if (detail === "gone") {
			edit.notes.push(COPY.gone);
			return;
		}
		if (detail.masked) edit.notes.push(COPY.masked);
		if (detail.cut) edit.notes.push(COPY.cut);
		for (const change of detail.files.filter((f) => sameFile(f, row.path))) {
			if (change.movedTo) edit.notes.push(`Moved to ${visibleText(change.movedTo)}`);
			if (change.op === "delete") edit.notes.push(COPY.deleted);
			if (change.cell) edit.notes.push(CELL_WORDS[change.cell]);
			for (const block of change.blocks) {
				if (block.kind === "patch") edit.blocks.push({ note: null, lines: block.lines });
				else if (block.kind === "text") {
					const lines: DiffLine[] = lineDiff("", block.text, { steps: 1 }).lines.map((l) => ({
						kind: "context",
						text: l.text,
					}));
					edit.blocks.push({ note: `${plural(lines.length, "line")} written`, lines });
				} else {
					const diff = lineDiff(block.before, block.after, budget);
					const notes: string[] = [];
					if (block.everywhere) notes.push(COPY.everywhere);
					if (!diff.exact) notes.push(TOO_DIFFERENT);
					else if (onlyFinalBreakDiffers(block.before, block.after)) notes.push(ONLY_FINAL_BREAK);
					else if (detail.masked && diff.added === 0 && diff.removed === 0) {
						notes.push(COPY.maskedSame);
					}
					edit.blocks.push({ note: notes.join(". ") || null, lines: diff.lines });
				}
			}
		}
	});
	return drawn;
}

export function lineCountOf(edits: readonly DrawnEdit[]): number {
	let count = 0;
	for (const edit of edits) for (const block of edit.blocks) count += block.lines.length;
	return count;
}

/** Edits asked for at a time. */
export const EDIT_BATCH = 20;

export interface FileStatus {
	loading: boolean;
	failed: boolean;
	/** How many edits "Show more" would ask for after the last loaded one; 0 when there are none. */
	more: number;
}

export function fileStatus(
	editIds: readonly number[],
	held: {
		details: ReadonlyMap<number, EditDetail>;
		pending: ReadonlySet<number>;
		failed: ReadonlySet<number>;
	},
): FileStatus {
	const loading = editIds.some((id) => held.pending.has(id));
	const failed = editIds.some((id) => held.failed.has(id));
	const left = editsPastLoaded(editIds, held.details).length;
	return { loading, failed, more: loading || failed ? 0 : Math.min(left, EDIT_BATCH) };
}
