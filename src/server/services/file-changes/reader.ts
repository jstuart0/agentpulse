/**
 * AGEN-183: what each prompt changed, derived from stored `events` rows. An index of a page of prompts and
 * edits with line counts, and the content of named edits.
 *
 * A page is bounded: at most `windows` windows of `window` ids, `rows` picked rows a window, and
 * `pageBytes` of tool input. The cursor has one rule: whatever stops a page names a floor, the lowest id
 * down to which everything has been read; `nextBeforeId` is the highest floor, and rows below it are not
 * on the page. So pages touch and never overlap.
 *
 * On SQLite every statement is its own `runInOwnTurn` job, because statements there block the event loop.
 * On Postgres they are real I/O and run directly, one after another. Never call either reader from inside
 * a `runInOwnTurn` job: a job that waits on another deadlocks the queue. When the queue is full they reject
 * with `OwnTurnBusyError`.
 */
import { type SQL, sql } from "drizzle-orm";
import {
	EDIT_TOOL_NAMES,
	type FileChangeContent,
	type FileChangeDetail,
	type FileChangeEdit,
	type FileChangeIndex,
	type FileChangePrompt,
	type FileChangeResult,
	type FileChangeSummary,
	type RecordedFileChange,
} from "../../../shared/file-changes.js";
import { type DiffBudget, lineDiff } from "../../../shared/line-diff.js";
import { config } from "../../config.js";
import { getDb } from "../../db/client.js";
import {
	JOIN,
	MAX_EVENT_ID,
	executeRows,
	literalInt,
	literalList,
	storedBytes,
} from "../../db/sql-helpers.js";
import { runInOwnTurn } from "../../util/own-turn.js";
import { readResponse } from "../ai/session-summary/response-text.js";
import { type Extraction, extractFileChanges } from "./extract.js";

export interface FileChangeLimits {
	/** Event ids one window looks at. */
	window: number;
	/** The most windows one page reads. */
	windows: number;
	/** The most prompt and edit rows picked from one window. */
	rows: number;
	/** Edits sized and loaded by one statement. */
	batch: number;
	/** An input over this is `too_large` and isn't loaded. */
	editBytes: number;
	/** Input one index page loads; never below `editBytes`, so the first edit always fits. */
	pageBytes: number;
	/** Input one detail read loads. */
	detailBytes: number;
	/** Patch lines one detail answer holds: a line costs far more in the answer than in the patch text. */
	detailLines: number;
	editSteps: number;
	pageSteps: number;
	/** Parsing and diffing yield once this long has passed since the last yield. */
	yieldMs: number;
}

export const FILE_CHANGE_LIMITS: Readonly<FileChangeLimits> = {
	window: 5_000,
	windows: 3,
	rows: 200,
	batch: 20,
	editBytes: 256 * 1024,
	pageBytes: 2 * 1024 * 1024,
	detailBytes: 1024 * 1024,
	detailLines: 10_000,
	editSteps: 400_000,
	pageSteps: 4_000_000,
	yieldMs: 4,
};

export const EXCERPT_CHARS = 300;

/** Test seams: smaller caps, and a clock and a yield that can be counted. */
export interface FileChangeReadOptions {
	limits?: Partial<FileChangeLimits>;
	now?: () => number;
	pause?: () => Promise<void>;
}

const PROMPT_EVENT = "UserPromptSubmit";
const POST_EVENTS = ["PostToolUse", "PostToolUseFailure"] as const;
/** Tools whose Post row proves nothing on its own: the response has to say it worked. */
const PATCH_TOOLS = ["apply_patch", "patch"] as const;
const SUCCESS_TEXT = "Success. Updated the following files:";
/** What Codex writes above a tool's own output, in either of its two shell formats. */
const CODEX_PREAMBLE = [
	/^Exit code: (-?\d+)$/,
	/^Process exited with code (-?\d+)$/,
	/^Chunk ID: \S+$/,
	/^Wall time:? [\d.]+ seconds$/,
	/^Total output lines: \d+$/,
	/^Original token count: \d+$/,
	/^Output:$/,
	/^$/,
];
/** More than the longest preamble. */
const PREAMBLE_LINES = 8;
/** How far over the limit a stored value may be and still have its text measured on Postgres. */
const STORED_SLACK_BYTES = 1024;

// ── the result rules ─────────────────────────────────────────────────────────

/** By tool name, not only agent type, because the agent type is the sender's own claim. */
function needsProof(agentType: string, toolName: string): boolean {
	if (agentType === "opencode") return false;
	return (
		agentType === "codex_cli" || (PATCH_TOOLS as readonly string[]).includes(toolName.toLowerCase())
	);
}

function resultOf(
	agentType: string,
	eventType: string,
	toolName: string,
	response: string | null,
): FileChangeResult {
	if (eventType === "PostToolUseFailure") return "failed";
	if (!needsProof(agentType, toolName)) return "applied";
	const { text, exitCode } = readResponse(response);
	if (exitCode !== null && exitCode !== 0) return "failed";
	return patchOutcome(text);
}

/**
 * The success line counts only as the first line of the tool's own output: further down it may be a file
 * or an error quoting it.
 */
function patchOutcome(text: string): FileChangeResult {
	let at = 0;
	for (let i = 0; i <= PREAMBLE_LINES && at < text.length; i++) {
		const newline = text.indexOf("\n", at);
		const line = text.slice(at, newline === -1 ? text.length : newline).replace(/\r$/, "");
		if (line.startsWith(SUCCESS_TEXT)) return "applied";
		const known = CODEX_PREAMBLE.map((pattern) => pattern.exec(line)).find((match) => match);
		if (!known) break;
		if (known[1] !== undefined && Number(known[1]) !== 0) return "failed";
		if (newline === -1) break;
		at = newline + 1;
	}
	return "unconfirmed";
}

// ── statements ───────────────────────────────────────────────────────────────

export function buildSessionStatement(sessionId: string): SQL {
	return sql`SELECT agent_type FROM sessions WHERE session_id = ${sessionId}`;
}

/** The response of a row whose result depends on it, NULL for any other. */
function proofResponse(agentType: string): SQL {
	if (agentType === "opencode") return sql`NULL`;
	const isPatch =
		agentType === "codex_cli"
			? sql``
			: sql` AND lower(e.tool_name) IN (${literalList(PATCH_TOOLS)})`;
	return sql`CASE WHEN e.event_type = 'PostToolUse'${isPatch} THEN e.tool_response END`;
}

/**
 * The session's ids below `beforeId`, newest first. Postgres, given `session_id = ?`, can gather the whole
 * session through another index and sort it, or walk the primary key past every newer row. Row comparisons
 * at both ends, with `session_id` in the sort, leave `(session_id, id)` as the index that seeks to the page
 * and stops at its end.
 */
function newestOfSession(sessionId: string, beforeId: number): SQL {
	if (config.dialect !== "postgres") {
		return sql`WHERE session_id = ${sessionId} AND id < ${beforeId} ORDER BY id DESC`;
	}
	return sql`WHERE (session_id, id) > (${sessionId}, 0) AND (session_id, id) < (${sessionId}, ${beforeId})
	ORDER BY session_id DESC, id DESC`;
}

export interface WindowParams {
	sessionId: string;
	beforeId: number;
	agentType: string;
	window: number;
	rows: number;
}

/**
 * One window: the newest `window` ids below `beforeId`, and among them the newest `rows` prompts and edit
 * calls. The pick is a correlated probe, one primary-key lookup per id, because Postgres can turn a join
 * into a scan of every event. Columns are joined for the chosen rows only. No input is sized or read here.
 * There is always at least one result row, carrying the window's lowest id and size.
 */
export function buildWindowStatement(params: WindowParams): SQL {
	return sql`
WITH ids AS MATERIALIZED (
	SELECT id FROM events
	${newestOfSession(params.sessionId, params.beforeId)} LIMIT ${literalInt(params.window)}
),
win AS (SELECT min(id) AS lo, count(*) AS n FROM ids),
picked AS (
	SELECT id FROM ids
	WHERE (
		SELECT 1 FROM events e WHERE e.id = ids.id AND (e.event_type = 'UserPromptSubmit'
			OR (e.event_type IN (${literalList(POST_EVENTS)}) AND lower(e.tool_name) IN (${literalList(EDIT_TOOL_NAMES)})))
	) = 1
	ORDER BY id DESC LIMIT ${literalInt(params.rows)}
)
SELECT win.lo AS lo, win.n AS n, e.id AS id, e.event_type AS event_type, e.tool_name AS tool_name,
	e.created_at AS created_at,
	CASE WHEN e.event_type = 'UserPromptSubmit' THEN substr(e.content, 1, ${literalInt(EXCERPT_CHARS)}) END AS excerpt,
	CASE WHEN e.event_type = 'UserPromptSubmit' AND length(e.content) > ${literalInt(EXCERPT_CHARS)} THEN 1 ELSE 0 END AS excerpt_cut,
	${proofResponse(params.agentType)} AS response
FROM win LEFT JOIN picked ON 1 = 1 LEFT JOIN events e ON e.id = picked.id
ORDER BY picked.id DESC`;
}

/**
 * The input's size in bytes of text. On Postgres the text is measured only when the stored value is near
 * the limit or under it (stored is the text's size or smaller, plus a few bytes), so a huge value is never
 * read to learn that it is huge.
 */
function inputBytes(editBytes: number): SQL {
	if (config.dialect !== "postgres") return storedBytes(sql.raw("e.tool_input"));
	return sql`COALESCE(CASE WHEN pg_column_size(e.tool_input) <= ${literalInt(editBytes + STORED_SLACK_BYTES)}
		THEN octet_length(e.tool_input::text) ELSE pg_column_size(e.tool_input) END, 0)`;
}

export interface InputParams {
	sessionId: string;
	ids: readonly number[];
	editBytes: number;
	/** What is left of the byte budget. */
	budget: number;
}

/**
 * Sizes the named rows, keeps a running total over those within the per-edit limit, and returns an input
 * only while the total fits the budget.
 */
function inputStatement(params: InputParams, order: SQL, filter: SQL, extra: SQL): SQL {
	const editBytes = literalInt(params.editBytes);
	const ids = sql.join(
		params.ids.map((id) => sql`${id}`),
		sql`, `,
	);
	return sql`
WITH sized AS (
	SELECT e.id AS id, ${inputBytes(params.editBytes)} AS bytes FROM events e
	WHERE e.session_id = ${params.sessionId} AND e.id IN (${ids})${filter}
),
run AS (
	SELECT id, bytes, SUM(CASE WHEN bytes <= ${editBytes} THEN bytes ELSE 0 END) OVER (ORDER BY id ${order}) AS total
	FROM sized
)
SELECT run.id AS id, run.bytes AS bytes, run.total AS total,
	CASE WHEN run.bytes <= ${editBytes} AND run.total <= ${params.budget} THEN CAST(e.tool_input AS text) END AS input${extra}
FROM run ${JOIN} events e ON e.id = run.id
ORDER BY run.id ${order}`;
}

/** The index's inputs, newest first. */
export function buildInputStatement(params: InputParams): SQL {
	return inputStatement(params, sql`DESC`, sql``, sql``);
}

/**
 * The detail's inputs, oldest first. A row that can't be an applied edit is left out here, so it costs
 * nothing from the budget; the exact rule is applied to what comes back.
 */
export function buildDetailStatement(params: InputParams & { agentType: string }): SQL {
	const found =
		config.dialect === "postgres"
			? sql`strpos(e.tool_response, ${SUCCESS_TEXT}) > 0`
			: sql`instr(e.tool_response, ${SUCCESS_TEXT}) > 0`;
	let proof = sql``;
	if (params.agentType === "codex_cli") proof = sql` AND ${found}`;
	else if (params.agentType !== "opencode") {
		proof = sql` AND (lower(e.tool_name) NOT IN (${literalList(PATCH_TOOLS)}) OR ${found})`;
	}
	const filter = sql` AND e.event_type = 'PostToolUse' AND lower(e.tool_name) IN (${literalList(EDIT_TOOL_NAMES)})${proof}`;
	const extra = sql`, e.tool_name AS tool_name, ${proofResponse(params.agentType)} AS response`;
	return inputStatement(params, sql`ASC`, filter, extra);
}

// ── running ──────────────────────────────────────────────────────────────────

function run<T extends Record<string, unknown>>(query: SQL): Promise<T[]> {
	const work = () => executeRows<T>(getDb(), query);
	return config.dialect === "sqlite" ? runInOwnTurn(work) : work();
}

async function agentTypeOf(sessionId: string): Promise<string | null> {
	const [row] = await run<{ agent_type: string }>(buildSessionStatement(sessionId));
	return row ? String(row.agent_type) : null;
}

/** Call after each edit: parsing and diffing are synchronous and can add up over a page. */
function pacer(options: FileChangeReadOptions, yieldMs: number): () => Promise<void> {
	const now = options.now ?? (() => performance.now());
	const pause = options.pause ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
	let last = now();
	return async () => {
		if (now() - last < yieldMs) return;
		await pause();
		last = now();
	};
}

/** The stored text of an input, read. A row that isn't JSON is logged by id alone. */
function readInput(eventId: number, toolName: string, input: string | null): Extraction {
	if (input === null) return { state: "missing" };
	try {
		return extractFileChanges(toolName, JSON.parse(input));
	} catch {
		console.warn(`[file-changes] unreadable tool input, event ${eventId}`);
		return { state: "unreadable" };
	}
}

function lineCount(text: string): number {
	if (text === "") return 0;
	let lines = 1;
	for (let at = text.indexOf("\n"); at !== -1 && at < text.length - 1; ) {
		lines++;
		at = text.indexOf("\n", at + 1);
	}
	return lines;
}

function summarize(file: RecordedFileChange, budget: DiffBudget): FileChangeSummary {
	let added = 0;
	let removed = 0;
	let written: number | undefined;
	let exact = true;
	let uncounted = false;
	for (const block of file.blocks) {
		if (block.kind === "text") written = (written ?? 0) + lineCount(block.text);
		else if (block.kind === "patch") {
			for (const line of block.lines) {
				if (line.kind === "add") added++;
				else if (line.kind === "remove") removed++;
			}
		} else {
			const diff = lineDiff(block.before, block.after, budget);
			// Inexact with nothing left is the budget's doing: those counts say nothing.
			if (!diff.exact && budget.steps <= 0) uncounted = true;
			added += diff.added;
			removed += diff.removed;
			exact &&= diff.exact;
		}
	}
	return {
		path: file.path,
		...(file.movedTo === undefined ? {} : { movedTo: file.movedTo }),
		op: file.op,
		...(file.cell === undefined ? {} : { cell: file.cell }),
		added: uncounted ? null : added,
		removed: uncounted ? null : removed,
		...(written === undefined ? {} : { writtenLines: written }),
		exact: exact && !uncounted,
	};
}

// ── the index ────────────────────────────────────────────────────────────────

interface WindowRow extends Record<string, unknown> {
	lo: number | string | null;
	n: number | string;
	id: number | string | null;
	event_type: string | null;
	tool_name: string | null;
	created_at: string | null;
	excerpt: string | null;
	excerpt_cut: number | string;
	response: string | null;
}

interface InputRow extends Record<string, unknown> {
	id: number | string;
	bytes: number | string;
	total: number | string;
	input: string | null;
	tool_name?: string;
	response?: string | null;
}

interface Picked {
	id: number;
	row: WindowRow;
}

/**
 * The windows of one page, newest first, and the floor they leave. A further window is read only when this
 * one was full, under the row cap and held no edit, so a window that hits the cap always ends the page.
 */
async function readWindows(
	sessionId: string,
	agentType: string,
	beforeId: number,
	limits: FileChangeLimits,
): Promise<{ picked: Picked[]; floor: number }> {
	const picked: Picked[] = [];
	let cursor = beforeId;
	let floor = 0;
	for (let i = 0; i < limits.windows; i++) {
		const rows = await run<WindowRow>(
			buildWindowStatement({
				sessionId,
				beforeId: cursor,
				agentType,
				window: limits.window,
				rows: limits.rows,
			}),
		);
		const found = rows.filter((row) => row.id !== null);
		for (const row of found) picked.push({ id: Number(row.id), row });
		const full = Number(rows[0]?.n ?? 0) >= limits.window;
		const lo = Number(rows[0]?.lo ?? 0);
		const capped = found.length >= limits.rows;
		floor = Math.max(full ? lo : 0, capped ? Number(found[found.length - 1]?.id) : 0);
		if (capped || !full || found.some((row) => row.event_type !== PROMPT_EVENT)) break;
		cursor = lo;
	}
	return { picked, floor };
}

/** Null when there is no such session. */
export async function readFileChangeIndex(
	sessionId: string,
	beforeId?: number,
	options: FileChangeReadOptions = {},
): Promise<FileChangeIndex | null> {
	const limits = { ...FILE_CHANGE_LIMITS, ...options.limits };
	const agentType = await agentTypeOf(sessionId);
	if (agentType === null) return null;
	const windows = await readWindows(sessionId, agentType, beforeId ?? MAX_EVENT_ID, limits);
	let floor = windows.floor;

	const prompts: FileChangePrompt[] = [];
	const edits: FileChangeEdit[] = [];
	const applied: FileChangeEdit[] = [];
	for (const { id, row } of windows.picked) {
		const createdAt = String(row.created_at);
		if (row.event_type === PROMPT_EVENT) {
			prompts.push({
				eventId: id,
				excerpt: row.excerpt,
				excerptCut: Number(row.excerpt_cut) === 1,
				createdAt,
			});
			continue;
		}
		const tool = String(row.tool_name);
		const result = resultOf(agentType, String(row.event_type), tool, row.response);
		const edit: FileChangeEdit = {
			eventId: id,
			createdAt,
			tool,
			result,
			content: null,
			cut: false,
			masked: false,
			files: [],
		};
		edits.push(edit);
		if (result === "applied") applied.push(edit);
	}

	const pace = pacer(options, limits.yieldMs);
	const page: DiffBudget = { steps: limits.pageSteps };
	const gone = new Set<number>();
	let left = limits.pageBytes;
	batches: for (let i = 0; i < applied.length; i += limits.batch) {
		const batch = applied.slice(i, i + limits.batch);
		const rows = await run<InputRow>(
			buildInputStatement({
				sessionId,
				ids: batch.map((edit) => edit.eventId),
				editBytes: limits.editBytes,
				budget: left,
			}),
		);
		const byId = new Map(rows.map((row) => [Number(row.id), row]));
		let used = 0;
		for (const edit of batch) {
			const row = byId.get(edit.eventId);
			// Deleted since its window was read.
			if (!row) {
				gone.add(edit.eventId);
				continue;
			}
			if (Number(row.bytes) > limits.editBytes) {
				edit.content = "too_large";
				continue;
			}
			if (Number(row.total) > left) {
				floor = Math.max(floor, edit.eventId + 1);
				break batches;
			}
			used = Number(row.total);
			const extraction = readInput(edit.eventId, edit.tool, row.input);
			edit.content = extraction.state satisfies FileChangeContent;
			if (extraction.state === "recorded") {
				edit.cut = extraction.cut;
				edit.masked = extraction.masked;
				const budget = { steps: Math.min(limits.editSteps, page.steps) };
				const given = budget.steps;
				edit.files = extraction.files.map((file) => summarize(file, budget));
				page.steps -= given - budget.steps;
			}
			await pace();
		}
		left -= used;
	}

	const onPage = (row: { eventId: number }) => row.eventId >= floor && !gone.has(row.eventId);
	return {
		v: 1,
		prompts: prompts.filter(onPage).reverse(),
		edits: edits.filter(onPage).reverse(),
		nextBeforeId: floor === 0 ? null : floor,
	};
}

// ── the detail ───────────────────────────────────────────────────────────────

function patchLines(files: readonly RecordedFileChange[]): number {
	let lines = 0;
	for (const file of files) {
		for (const block of file.blocks) if (block.kind === "patch") lines += block.lines.length;
	}
	return lines;
}

/** The files with their patch lines past the first `max` left off. Every file keeps its path. */
function firstPatchLines(files: readonly RecordedFileChange[], max: number): RecordedFileChange[] {
	let left = max;
	return files.map((file) => ({
		...file,
		blocks: file.blocks.flatMap((block): RecordedFileChange["blocks"] => {
			if (block.kind !== "patch") return [block];
			const lines = block.lines.slice(0, left);
			left -= lines.length;
			return lines.length === 0 ? [] : [{ ...block, lines }];
		}),
	}));
}

/** The content of the named edits, oldest first. Null when there is no such session. */
export async function readFileChangeDetail(
	sessionId: string,
	ids: readonly number[],
	options: FileChangeReadOptions = {},
): Promise<FileChangeDetail | null> {
	const limits = { ...FILE_CHANGE_LIMITS, ...options.limits };
	const agentType = await agentTypeOf(sessionId);
	if (agentType === null) return null;
	const rows = await run<InputRow>(
		buildDetailStatement({
			sessionId,
			ids,
			agentType,
			editBytes: limits.editBytes,
			budget: limits.detailBytes,
		}),
	);
	const byId = new Map(rows.map((row) => [Number(row.id), row]));
	const detail: FileChangeDetail = { v: 1, edits: [], notReturned: [], notFound: [] };
	const pace = pacer(options, limits.yieldMs);
	let linesLeft = limits.detailLines;
	// Once one edit is held back the later ones are too, so an answer never skips an edit.
	let full = false;
	for (const id of [...ids].sort((a, b) => a - b)) {
		const row = byId.get(id);
		const tool = String(row?.tool_name);
		if (
			!row ||
			// No input, or too much of it: asking again would not help.
			Number(row.bytes) === 0 ||
			Number(row.bytes) > limits.editBytes ||
			resultOf(agentType, "PostToolUse", tool, row.response ?? null) !== "applied"
		) {
			detail.notFound.push(id);
			continue;
		}
		if (full || Number(row.total) > limits.detailBytes) {
			detail.notReturned.push(id);
			continue;
		}
		const extraction = readInput(id, tool, row.input);
		if (extraction.state === "recorded") {
			let { files, cut } = extraction;
			const lines = patchLines(files);
			if (lines > linesLeft) {
				// The first edit of an answer is cut to fit, so asking again always makes progress.
				if (detail.edits.length > 0) {
					full = true;
					detail.notReturned.push(id);
					continue;
				}
				files = firstPatchLines(files, linesLeft);
				cut = true;
			}
			linesLeft -= Math.min(lines, linesLeft);
			detail.edits.push({ eventId: id, files, cut, masked: extraction.masked });
		} else detail.notFound.push(id);
		await pace();
	}
	return detail;
}
