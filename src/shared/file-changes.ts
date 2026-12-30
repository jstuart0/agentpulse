/**
 * AGEN-183: what a recorded edit call changed, in one shape for every agent, and how edits are grouped
 * under the prompt they followed.
 */
import type { DiffLine } from "./line-diff.js";

/** Tool names (lowercase) that edit files. The session summary's ledger reads the same list. */
export const EDIT_TOOLS: readonly string[] = [
	"write",
	"edit",
	"multiedit",
	"notebookedit",
	"apply_patch",
	"create",
];

/** Every tool name whose input can be read as a file change. `patch` is OpenCode's. */
export const EDIT_TOOL_NAMES = [...EDIT_TOOLS, "patch"] as const;

export type ChangeOp = "edit" | "write" | "create" | "delete" | "notebook";

export type ChangeBlock =
	| { kind: "replace"; before: string; after: string; everywhere?: true }
	| { kind: "text"; text: string }
	| { kind: "patch"; lines: DiffLine[] };

/** What a notebook edit did to its cell. */
export type CellOp = "added" | "deleted" | "replaced";

export interface RecordedFileChange {
	/** Null when the sender didn't keep the path. */
	path: string | null;
	movedTo?: string;
	op: ChangeOp;
	/** Set when `op` is `notebook`. A deleted cell has no blocks. */
	cell?: CellOp;
	blocks: ChangeBlock[];
}

export interface FileEdits<E, F> {
	path: string | null;
	/** Ascending by edit id; one entry per time the edit touched the path. */
	changes: { edit: E; file: F }[];
}

export interface PromptGroup<P, E, F> {
	/** Null: edits from before the first prompt that was given. */
	prompt: P | null;
	edits: E[];
	/** In the order the files were first touched. */
	files: FileEdits<E, F>[];
}

/**
 * An edit belongs to the newest prompt with a lower event id. Groups come oldest first, one per prompt
 * (with or without edits), led by the group for earlier edits when there are any.
 */
export function groupByPrompt<
	P extends { eventId: number },
	F extends { path: string | null },
	E extends { eventId: number; files: readonly F[] },
>(prompts: readonly P[], edits: readonly E[]): PromptGroup<P, E, F>[] {
	const byId = (a: { eventId: number }, b: { eventId: number }) => a.eventId - b.eventId;
	const earlier: PromptGroup<P, E, F> = { prompt: null, edits: [], files: [] };
	const groups = [...prompts]
		.sort(byId)
		.map((prompt): PromptGroup<P, E, F> => ({ prompt, edits: [], files: [] }));
	const seen = new Map<PromptGroup<P, E, F>, Map<string, FileEdits<E, F>>>();

	let next = 0;
	for (const edit of [...edits].sort(byId)) {
		while (next < groups.length && (groups[next]?.prompt as P).eventId < edit.eventId) next++;
		const group = groups[next - 1] ?? earlier;
		group.edits.push(edit);
		let paths = seen.get(group);
		if (!paths) {
			paths = new Map();
			seen.set(group, paths);
		}
		for (const file of edit.files) {
			// Two files whose paths weren't kept are not known to be the same file.
			let entry = file.path === null ? undefined : paths.get(file.path);
			if (!entry) {
				entry = { path: file.path, changes: [] };
				group.files.push(entry);
				if (file.path !== null) paths.set(file.path, entry);
			}
			entry.changes.push({ edit, file });
		}
	}
	return earlier.edits.length > 0 ? [earlier, ...groups] : groups;
}

// ── what the two reads answer ────────────────────────────────────────────────

export type FileChangeResult = "applied" | "failed" | "unconfirmed";
export type FileChangeContent = "recorded" | "too_large" | "withheld" | "missing" | "unreadable";

/** The most ids one detail read takes. */
export const MAX_DETAIL_IDS = 20;

export interface FileChangePrompt {
	eventId: number;
	excerpt: string | null;
	excerptCut: boolean;
	createdAt: string;
}

export interface FileChangeSummary {
	path: string | null;
	movedTo?: string;
	op: ChangeOp;
	cell?: CellOp;
	/** Null when the diff budget ran out before this file was counted. */
	added: number | null;
	removed: number | null;
	/** Lines of a whole write or a notebook cell. Never counted as added: earlier content isn't recorded. */
	writtenLines?: number;
	/** False when the counts are "every old line removed, every new line added". */
	exact: boolean;
}

export interface FileChangeEdit {
	eventId: number;
	createdAt: string;
	tool: string;
	result: FileChangeResult;
	/** Null unless `result` is `applied`. */
	content: FileChangeContent | null;
	cut: boolean;
	masked: boolean;
	/** Empty unless `content` is `recorded`. */
	files: FileChangeSummary[];
}

export interface FileChangeIndex {
	v: 1;
	/** Both lists are ascending by event id. */
	prompts: FileChangePrompt[];
	edits: FileChangeEdit[];
	/** The next page holds the rows below this id; null when the log has been read to its start. */
	nextBeforeId: number | null;
}

export interface FileChangeDetailEdit {
	eventId: number;
	files: RecordedFileChange[];
	cut: boolean;
	masked: boolean;
}

export interface FileChangeDetail {
	v: 1;
	edits: FileChangeDetailEdit[];
	/** Past the answer's size budget: ask for these again. */
	notReturned: number[];
	/** Not an applied edit of this session whose content can be shown. */
	notFound: number[];
}
