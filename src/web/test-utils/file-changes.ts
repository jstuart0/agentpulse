/** AGEN-183: hand-built rows for the Changes tab's tests. */
import type {
	FileChangeDetailEdit,
	FileChangeEdit,
	FileChangeIndex,
	FileChangePrompt,
	FileChangeSummary,
} from "../../shared/file-changes.js";

export const prompt = (eventId: number, excerpt: string | null = `prompt ${eventId}`) =>
	({ eventId, excerpt, excerptCut: false, createdAt: "2026-10-01 10:00:00" }) as FileChangePrompt;

export const summary = (path: string | null, more: Partial<FileChangeSummary> = {}) =>
	({ path, op: "edit", added: 1, removed: 1, exact: true, ...more }) as FileChangeSummary;

export const edit = (
	eventId: number,
	files: FileChangeSummary[] = [summary("/repo/a.ts")],
	more: Partial<FileChangeEdit> = {},
): FileChangeEdit => ({
	eventId,
	createdAt: "2026-10-01 10:00:00",
	tool: "Edit",
	result: "applied",
	content: "recorded",
	cut: false,
	masked: false,
	files,
	...more,
});

export const indexPage = (
	prompts: FileChangePrompt[],
	edits: FileChangeEdit[],
	nextBeforeId: number | null = null,
): FileChangeIndex => ({ v: 1, prompts, edits, nextBeforeId });

export const detailEdit = (
	eventId: number,
	before = "old line",
	after = "new line",
	path = "/repo/a.ts",
): FileChangeDetailEdit => ({
	eventId,
	files: [{ path, op: "edit", blocks: [{ kind: "replace", before, after }] }],
	cut: false,
	masked: false,
});
