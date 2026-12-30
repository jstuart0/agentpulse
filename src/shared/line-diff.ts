/**
 * AGEN-183: a line diff for text an agent or a file supplied. Total, pure and bounded: past any cap it
 * answers "every old line removed, every new line added" and says so with `exact: false`.
 */

export interface DiffLine {
	kind: "add" | "remove" | "context";
	text: string;
}

export interface LineDiff {
	lines: DiffLine[];
	added: number;
	removed: number;
	exact: boolean;
}

/** Decremented as the diff works; share one object to bound a batch. */
export interface DiffBudget {
	steps: number;
}

export const DEFAULT_DIFF_STEPS = 400_000;
/** Per side, after the common start and end are trimmed. */
export const MAX_DIFF_LINES = 4_000;
/** Bounds the memory the Myers trace takes. */
export const MAX_EDIT_DISTANCE = 600;

/** One final newline ends the last line rather than starting another; `""` is no lines. */
function toLines(text: string): string[] {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** Lines as integers, so a comparison costs the same however long or alike the lines are. */
function intern(lines: readonly string[], ids: Map<string, number>): Int32Array {
	const out = new Int32Array(lines.length);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		let id = ids.get(line);
		if (id === undefined) {
			id = ids.size;
			ids.set(line, id);
		}
		out[i] = id;
	}
	return out;
}

function take(budget: DiffBudget): boolean {
	if (budget.steps <= 0) return false;
	budget.steps--;
	return true;
}

/**
 * Myers' greedy search. `trace[d]` holds, for the diagonals -d..d, how far down `a` each got with d
 * edits. Null when a cap is reached first.
 */
function search(a: Int32Array, b: Int32Array, budget: DiffBudget): Int32Array[] | null {
	const n = a.length;
	const m = b.length;
	const limit = Math.min(n + m, MAX_EDIT_DISTANCE);
	const furthest = new Int32Array(2 * limit + 3);
	const zero = limit + 1;
	const trace: Int32Array[] = [];
	for (let d = 0; d <= limit; d++) {
		for (let k = -d; k <= d; k += 2) {
			if (!take(budget)) return null;
			const down =
				k === -d ||
				(k !== d && (furthest[zero + k - 1] as number) < (furthest[zero + k + 1] as number));
			let x = down ? (furthest[zero + k + 1] as number) : (furthest[zero + k - 1] as number) + 1;
			let y = x - k;
			while (x < n && y < m) {
				if (!take(budget)) return null;
				if (a[x] !== b[y]) break;
				x++;
				y++;
			}
			furthest[zero + k] = x;
			if (x >= n && y >= m) {
				trace.push(furthest.slice(zero - d, zero + d + 1));
				return trace;
			}
		}
		trace.push(furthest.slice(zero - d, zero + d + 1));
	}
	return null;
}

/** Walks the trace back from the end and returns the edit script in order. */
function backtrack(
	trace: Int32Array[],
	before: readonly string[],
	after: readonly string[],
): DiffLine[] {
	const lines: DiffLine[] = [];
	let x = before.length;
	let y = after.length;
	for (let d = trace.length - 1; d > 0; d--) {
		const previous = trace[d - 1] as Int32Array;
		// Diagonal k of round d - 1 sits at index k + (d - 1).
		const at = (k: number) => previous[k + d - 1] as number;
		const k = x - y;
		const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
		const fromK = down ? k + 1 : k - 1;
		const fromX = at(fromK);
		const snakeStart = down ? fromX : fromX + 1;
		while (x > snakeStart) {
			x--;
			y--;
			lines.push({ kind: "context", text: before[x] as string });
		}
		if (down) lines.push({ kind: "add", text: after[--y] as string });
		else lines.push({ kind: "remove", text: before[--x] as string });
	}
	while (x > 0 && y > 0) {
		x--;
		y--;
		lines.push({ kind: "context", text: before[x] as string });
	}
	return lines.reverse();
}

/** Within each changed run, removed lines first: the order a person reads a replacement in. */
function removalsFirst(script: readonly DiffLine[]): DiffLine[] {
	const out: DiffLine[] = [];
	let adds: DiffLine[] = [];
	const flush = () => {
		for (const line of adds) out.push(line);
		adds = [];
	};
	for (const line of script) {
		if (line.kind === "add") adds.push(line);
		else {
			if (line.kind === "context") flush();
			out.push(line);
		}
	}
	flush();
	return out;
}

interface Middle {
	lines: DiffLine[];
	exact: boolean;
}

function replaceAll(before: readonly string[], after: readonly string[], exact: boolean): Middle {
	const lines: DiffLine[] = [];
	for (const text of before) lines.push({ kind: "remove", text });
	for (const text of after) lines.push({ kind: "add", text });
	return { lines, exact };
}

function diffMiddle(
	before: readonly string[],
	after: readonly string[],
	budget: DiffBudget,
): Middle {
	const n = before.length;
	const m = after.length;
	if (n === 0 || m === 0) return replaceAll(before, after, true);
	// The distance is at least the difference in length, so that alone can rule the search out.
	if (n > MAX_DIFF_LINES || m > MAX_DIFF_LINES || Math.abs(n - m) > MAX_EDIT_DISTANCE) {
		return replaceAll(before, after, false);
	}
	const ids = new Map<string, number>();
	const trace = search(intern(before, ids), intern(after, ids), budget);
	if (!trace) return replaceAll(before, after, false);
	return { lines: removalsFirst(backtrack(trace, before, after)), exact: true };
}

/** Said for an edit that only adds or removes the final newline: no line of its diff differs. */
export const ONLY_FINAL_BREAK = "Only the final line break changed.";

export function onlyFinalBreakDiffers(before: string, after: string): boolean {
	const [shorter, longer] = before.length < after.length ? [before, after] : [after, before];
	// Against no text at all, the newline is itself a line.
	return shorter !== "" && longer === `${shorter}\n`;
}

export function lineDiff(
	before: string,
	after: string,
	budget: DiffBudget = { steps: DEFAULT_DIFF_STEPS },
): LineDiff {
	const a = toLines(before);
	const b = toLines(after);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (
		end < a.length - start &&
		end < b.length - start &&
		a[a.length - 1 - end] === b[b.length - 1 - end]
	) {
		end++;
	}
	const middle = diffMiddle(a.slice(start, a.length - end), b.slice(start, b.length - end), budget);

	const lines: DiffLine[] = [];
	for (let i = 0; i < start; i++) lines.push({ kind: "context", text: a[i] as string });
	let added = 0;
	let removed = 0;
	for (const line of middle.lines) {
		if (line.kind === "add") added++;
		else if (line.kind === "remove") removed++;
		lines.push(line);
	}
	for (let i = a.length - end; i < a.length; i++) {
		lines.push({ kind: "context", text: a[i] as string });
	}
	return { lines, added, removed, exact: middle.exact };
}
