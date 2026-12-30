/**
 * AGEN-183: reads a stored edit call's input, whichever agent sent it, into the files it changed. The input
 * is hostile text: every read is by own key, the patch scan is one linear pass with no regex, the output is
 * capped, and no JSON value makes it throw.
 */
import {
	type CellOp,
	type ChangeBlock,
	type ChangeOp,
	EDIT_TOOL_NAMES,
	type RecordedFileChange,
} from "../../../shared/file-changes.js";
import type { DiffLine } from "../../../shared/line-diff.js";

export type Extraction =
	| { state: "recorded"; files: RecordedFileChange[]; cut: boolean; masked: boolean }
	| { state: "too_large" | "withheld" | "missing" | "unreadable" };

/** The most files, and the most blocks in all, one call gives. Past either, `cut`. */
export const MAX_FILES = 200;
export const MAX_BLOCKS = 500;

/** What the OpenCode plugin appends to a string it cut, and puts in place of one it dropped. */
export const PLUGIN_TRUNCATION_TEXT = "\n[truncated by the AgentPulse plugin]";
export const PLUGIN_OMITTED_TEXT = "[omitted]";

const PATCH_TOOLS = new Set(["apply_patch", "patch"]);
const EDIT_NAMES = new Set<string>(EDIT_TOOL_NAMES);

const PATH_KEYS = ["file_path", "filePath", "path", "notebook_path"];
const OLD_KEYS = ["old_string", "oldString", "old_str"];
const NEW_KEYS = ["new_string", "newString", "new_str"];
const CONTENT_KEYS = ["content", "file_text"];
const PATCH_KEYS = ["patchText", "patch", "input", "command"];

type Json = Record<string, unknown>;

interface Flags {
	cut: boolean;
	masked: boolean;
}

/** An input the reader can't draw. Thrown inside this file only. */
class Unreadable extends Error {}

function isObject(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function own(input: Json, key: string): unknown {
	return Object.hasOwn(input, key) ? input[key] : undefined;
}

/** The one string the aliases give. Two that disagree, or a value that isn't text, can't be read. */
function alias(input: Json, keys: readonly string[]): string | undefined {
	let found: string | undefined;
	for (const key of keys) {
		let value = own(input, key);
		if (value === undefined || value === null) continue;
		// Codex's argv form of a patch.
		if (key === "command" && Array.isArray(value)) {
			if (value.length !== 2 || value[0] !== "apply_patch") throw new Unreadable();
			value = value[1];
		}
		if (typeof value !== "string" || (found !== undefined && found !== value)) {
			throw new Unreadable();
		}
		found = value;
	}
	return found;
}

function note(text: string, flags: Flags): string {
	if (text.includes("[REDACTED")) {
		flags.masked = true;
		if (text.includes("[REDACTED:over_limit]")) flags.cut = true;
	}
	if (text.endsWith(PLUGIN_TRUNCATION_TEXT)) flags.cut = true;
	return text;
}

/** False for a value the plugin dropped: there is nothing of it to show. */
function kept(text: string, flags: Flags): boolean {
	if (text !== PLUGIN_OMITTED_TEXT) {
		note(text, flags);
		return true;
	}
	flags.cut = true;
	return false;
}

function replaceBlock(source: Json, flags: Flags): ChangeBlock | null {
	const before = alias(source, OLD_KEYS);
	const after = alias(source, NEW_KEYS);
	if (before === undefined || after === undefined) throw new Unreadable();
	const beforeKept = kept(before, flags);
	const afterKept = kept(after, flags);
	if (!beforeKept || !afterKept) return null;
	const everywhere = own(source, "replace_all") === true || own(source, "replaceAll") === true;
	return { kind: "replace", before, after, ...(everywhere ? { everywhere: true as const } : {}) };
}

function textBlocks(text: string, flags: Flags): ChangeBlock[] {
	return kept(text, flags) ? [{ kind: "text", text }] : [];
}

function editList(edits: unknown, flags: Flags): ChangeBlock[] {
	if (edits === PLUGIN_OMITTED_TEXT) {
		flags.cut = true;
		return [];
	}
	if (!Array.isArray(edits) || edits.length === 0) throw new Unreadable();
	if (edits.length > MAX_BLOCKS) flags.cut = true;
	const blocks: ChangeBlock[] = [];
	for (const item of edits.slice(0, MAX_BLOCKS)) {
		if (item === PLUGIN_OMITTED_TEXT) flags.cut = true;
		else if (!isObject(item)) throw new Unreadable();
		else {
			const block = replaceBlock(item, flags);
			if (block) blocks.push(block);
		}
	}
	return blocks;
}

function cellOp(mode: unknown): CellOp {
	if (mode === "delete") return "deleted";
	if (mode === "insert") return "added";
	if ((mode ?? "replace") === "replace") return "replaced";
	throw new Unreadable();
}

/** A call that names one file: an edit, a list of edits, a whole write or a notebook cell. */
function singleFile(tool: string, input: Json, flags: Flags): RecordedFileChange {
	const rawPath = alias(input, PATH_KEYS);
	if (rawPath === undefined || rawPath === "") throw new Unreadable();
	const path = kept(rawPath, flags) ? rawPath : null;
	const file = (op: ChangeOp, blocks: ChangeBlock[]) => ({ path, op, blocks });

	const source = alias(input, ["new_source"]);
	const content = alias(input, CONTENT_KEYS);
	const edits = own(input, "edits") ?? undefined;
	const replaces = [...OLD_KEYS, ...NEW_KEYS].some((key) => (own(input, key) ?? null) !== null);
	// Two accounts of one call: picking either would be a guess.
	const forms = [source !== undefined, content !== undefined, edits !== undefined, replaces];
	if (forms.filter(Boolean).length > 1) throw new Unreadable();

	if (tool === "notebookedit") {
		const cell = cellOp(own(input, "edit_mode"));
		if (cell === "deleted") return { ...file("notebook", []), cell };
		if (source === undefined) throw new Unreadable();
		return { ...file("notebook", source ? textBlocks(source, flags) : []), cell };
	}
	if (content !== undefined) {
		return file(tool === "create" ? "create" : "write", textBlocks(content, flags));
	}
	if (edits !== undefined) return file("edit", editList(edits, flags));
	if (replaces) {
		const block = replaceBlock(input, flags);
		return file("edit", block ? [block] : []);
	}
	throw new Unreadable();
}

const FILE_MARKERS: readonly [string, ChangeOp][] = [
	["*** Add File:", "create"],
	["*** Update File:", "edit"],
	["*** Delete File:", "delete"],
];
const MOVE_MARKER = "*** Move to:";
const LINE_KINDS: Record<string, DiffLine["kind"]> = { "+": "add", "-": "remove", " ": "context" };

/** One pass over the lines of an `apply_patch` text. */
function parsePatch(text: string, flags: Flags): RecordedFileChange[] {
	const rows = text.split("\n");
	if (rows[rows.length - 1] === "") rows.pop();
	const files: RecordedFileChange[] = [];
	let file: RecordedFileChange | null = null;
	let lines: DiffLine[] | null = null;
	let blocks = 0;
	let ended = false;

	for (const row of rows) {
		if (row.startsWith("*** ")) {
			const marker = FILE_MARKERS.find(([prefix]) => row.startsWith(prefix));
			if (marker) {
				const [prefix, op] = marker;
				const path = row.slice(prefix.length).trim();
				lines = null;
				file = null;
				ended = false;
				if (path === "") flags.cut = true;
				else if (files.length >= MAX_FILES) flags.cut = true;
				else {
					file = { path, op, blocks: [] };
					files.push(file);
				}
			} else if (row.startsWith(MOVE_MARKER)) {
				const to = row.slice(MOVE_MARKER.length).trim();
				if (file?.op === "edit" && to !== "") file.movedTo = to;
				else flags.cut = true;
			} else if (row.trimEnd() === "*** End Patch") {
				ended = true;
				file = null;
				lines = null;
			} else if (row.trimEnd() !== "*** Begin Patch" && row.trimEnd() !== "*** End of File") {
				if (file) flags.cut = true;
			}
			continue;
		}
		// Text outside a file section is the shell around the patch.
		if (!file) continue;
		if (file.op === "edit" && row.startsWith("@@")) {
			lines = null;
			continue;
		}
		let kind: DiffLine["kind"] | undefined = LINE_KINDS[row.charAt(0)];
		if (file.op === "edit" && (row === "" || row === "\r")) kind = "context";
		if (!kind || file.op === "delete" || (file.op === "create" && kind !== "add")) {
			if (row !== "") flags.cut = true;
			continue;
		}
		if (!lines) {
			if (blocks >= MAX_BLOCKS) {
				flags.cut = true;
				continue;
			}
			blocks++;
			lines = [];
			file.blocks.push({ kind: "patch", lines });
		}
		lines.push({ kind, text: row.slice(1) });
	}
	if (!ended) flags.cut = true;
	return files;
}

function patchText(input: unknown): string {
	if (typeof input === "string") return input;
	if (!isObject(input)) throw new Unreadable();
	const text = alias(input, PATCH_KEYS);
	if (text === undefined) throw new Unreadable();
	return text;
}

export function extractFileChanges(toolName: string, input: unknown): Extraction {
	if (input === null || input === undefined) return { state: "missing" };
	// The server replaces text it wouldn't store with a marker.
	if (typeof input === "string" && input.startsWith("[REDACTED:")) return { state: "withheld" };
	if (isObject(input)) {
		if (Object.hasOwn(input, "_withheld")) return { state: "withheld" };
		if (own(input, "truncated") === true && Object.hasOwn(input, "raw")) {
			return { state: "too_large" };
		}
	}
	const tool = toolName.toLowerCase();
	if (!EDIT_NAMES.has(tool)) return { state: "unreadable" };

	const flags: Flags = { cut: false, masked: false };
	try {
		let files: RecordedFileChange[];
		if (PATCH_TOOLS.has(tool)) {
			files = parsePatch(note(patchText(input), flags), flags);
		} else {
			if (!isObject(input)) return { state: "unreadable" };
			files = [singleFile(tool, input, flags)];
		}
		if (files.length === 0) return { state: "unreadable" };
		return { state: "recorded", files, cut: flags.cut, masked: flags.masked };
	} catch (err) {
		if (err instanceof Unreadable) return { state: "unreadable" };
		throw err;
	}
}
