/**
 * Token usage from a Claude Code transcript (AGEN-164, relay plan). One line per streamed chunk of an API
 * request carries `requestId`, `message.model` and `message.usage`; the chunks of one request repeat the
 * same request with growing output counts, so a request counts once, at the maximum of each counter. Only
 * numbers and model ids are kept: no text from a line ever leaves this module, except the line's `cwd`,
 * which the caller needs for the exclusion rule and which is never stored in the state.
 *
 * Embedded into `scripts/relay.ts` by `bun run embed:relay-update`; imports nothing.
 */

export const CLAUDE_TRANSCRIPT_RUN_KEY = "transcript";
export const CLAUDE_TRANSCRIPT_MAX_LINE_CHARS = 256 * 1024;
export const CLAUDE_TRANSCRIPT_MAX_MODELS = 8;
const FINISHED_REQUEST_MEMORY = 64;
const COUNTER_MAX = 100_000_000_000;

interface ClaudeUsageCounters {
	input: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	output: number;
}

export interface ClaudeTranscriptUsageState {
	v: 1;
	/** Finished requests, summed per model. */
	models: Record<string, ClaudeUsageCounters>;
	/** The request being streamed: its counters so far (the maximum seen of each). */
	current: { requestId: string; model: string; counters: ClaudeUsageCounters } | null;
	/** The most recent finished request ids, so a request resumed after another one is ignored. */
	finished: string[];
}

export interface ClaudeUsageEntry {
	model: string;
	runKey: string;
	input: number;
	cachedInput: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	output: number;
}

export type ClaudeLineResult =
	| { kind: "usage"; cwd?: string }
	| { kind: "other"; cwd?: string }
	| {
			kind: "skipped";
			why: "too_long" | "not_json" | "foreign_session" | "bad_usage" | "too_many_models";
	  };

export interface ClaudeTranscriptUsageAccumulator {
	feedLine(line: string): ClaudeLineResult;
	entries(): ClaudeUsageEntry[];
	state(): ClaudeTranscriptUsageState;
	skipped(): number;
}

const zero = (): ClaudeUsageCounters => ({
	input: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0,
});

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function counter(v: unknown): number | null {
	return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= COUNTER_MAX ? v : null;
}

function validCounters(v: unknown): ClaudeUsageCounters | null {
	if (!isPlainObject(v)) return null;
	const out = zero();
	for (const key of Object.keys(out) as (keyof ClaudeUsageCounters)[]) {
		const n = counter(v[key]);
		if (n === null) return null;
		out[key] = n;
	}
	return out;
}

const MODEL_PATTERN = /^[A-Za-z0-9_.:/@+-]{1,128}$/;
const REQUEST_PATTERN = /^[A-Za-z0-9_.:#-]{1,200}$/;

function normalizeModel(model: string): string {
	return model.replace(/\[[^\]]*\]$/, "");
}

/** What a saved state must be to be believed; anything else starts fresh. */
function validState(raw: unknown): ClaudeTranscriptUsageState | null {
	if (!isPlainObject(raw) || raw.v !== 1 || !isPlainObject(raw.models)) return null;
	const names = Object.keys(raw.models);
	if (names.length > CLAUDE_TRANSCRIPT_MAX_MODELS) return null;
	const models: Record<string, ClaudeUsageCounters> = {};
	for (const name of names) {
		const counters = validCounters(raw.models[name]);
		if (!MODEL_PATTERN.test(name) || !counters) return null;
		models[name] = counters;
	}
	let current: ClaudeTranscriptUsageState["current"] = null;
	if (raw.current !== null && raw.current !== undefined) {
		const c = raw.current;
		if (!isPlainObject(c)) return null;
		const counters = validCounters(c.counters);
		if (
			typeof c.requestId !== "string" ||
			!REQUEST_PATTERN.test(c.requestId) ||
			typeof c.model !== "string" ||
			!MODEL_PATTERN.test(c.model) ||
			!counters
		) {
			return null;
		}
		current = { requestId: c.requestId, model: c.model, counters };
	}
	if (!Array.isArray(raw.finished) || raw.finished.length > FINISHED_REQUEST_MEMORY) return null;
	if (!raw.finished.every((id) => typeof id === "string" && REQUEST_PATTERN.test(id))) return null;
	return { v: 1, models, current, finished: [...(raw.finished as string[])] };
}

export function createClaudeTranscriptUsageAccumulator(
	sessionId: string,
	saved?: unknown,
): ClaudeTranscriptUsageAccumulator {
	const state: ClaudeTranscriptUsageState = validState(saved) ?? {
		v: 1,
		models: {},
		current: null,
		finished: [],
	};
	let skippedLines = 0;

	function finishCurrent() {
		const current = state.current;
		if (!current) return;
		const into = state.models[current.model] ?? zero();
		for (const key of Object.keys(into) as (keyof ClaudeUsageCounters)[]) {
			into[key] += current.counters[key];
		}
		state.models[current.model] = into;
		state.finished.push(current.requestId);
		if (state.finished.length > FINISHED_REQUEST_MEMORY) state.finished.shift();
		state.current = null;
	}

	function skip(why: Extract<ClaudeLineResult, { kind: "skipped" }>["why"]): ClaudeLineResult {
		skippedLines++;
		return { kind: "skipped", why };
	}

	return {
		feedLine(line) {
			if (line.length > CLAUDE_TRANSCRIPT_MAX_LINE_CHARS) return skip("too_long");
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				return skip("not_json");
			}
			if (!isPlainObject(parsed)) return skip("not_json");
			if (parsed.sessionId !== sessionId) return skip("foreign_session");
			const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;
			const message = parsed.message;
			if (parsed.type !== "assistant" || !isPlainObject(message) || !isPlainObject(message.usage)) {
				return { kind: "other", ...(cwd ? { cwd } : {}) };
			}
			const requestId = parsed.requestId;
			const rawModel = message.model;
			if (
				typeof requestId !== "string" ||
				!REQUEST_PATTERN.test(requestId) ||
				typeof rawModel !== "string"
			) {
				return skip("bad_usage");
			}
			const model = normalizeModel(rawModel);
			if (!MODEL_PATTERN.test(model)) return skip("bad_usage");
			const u = message.usage;
			const cache = isPlainObject(u.cache_creation) ? u.cache_creation : null;
			const input = counter(u.input_tokens);
			const output = counter(u.output_tokens);
			const cacheRead = counter(u.cache_read_input_tokens ?? 0);
			const w5 = cache ? counter(cache.ephemeral_5m_input_tokens ?? 0) : null;
			const w1 = cache ? counter(cache.ephemeral_1h_input_tokens ?? 0) : null;
			const creation = counter(u.cache_creation_input_tokens ?? 0);
			if (input === null || output === null || cacheRead === null || creation === null) {
				return skip("bad_usage");
			}
			// Without the per-ttl split, the whole write counts as the 5 minute kind (the default).
			const cacheWrite5m = w5 !== null && w1 !== null ? w5 : creation;
			const cacheWrite1h = w5 !== null && w1 !== null ? w1 : 0;
			const counters: ClaudeUsageCounters = {
				input,
				cacheRead,
				cacheWrite5m,
				cacheWrite1h,
				output,
			};
			if (state.current && state.current.requestId === requestId) {
				for (const key of Object.keys(counters) as (keyof ClaudeUsageCounters)[]) {
					state.current.counters[key] = Math.max(state.current.counters[key], counters[key]);
				}
				return { kind: "usage", ...(cwd ? { cwd } : {}) };
			}
			// Another request: a repeat of one already finished is ignored (streamed chunks interleave rarely).
			if (state.finished.includes(requestId)) return { kind: "other", ...(cwd ? { cwd } : {}) };
			const known = Object.keys(state.models);
			if (
				!known.includes(model) &&
				known.length + (state.current && !known.includes(state.current.model) ? 1 : 0) >=
					CLAUDE_TRANSCRIPT_MAX_MODELS
			) {
				return skip("too_many_models");
			}
			finishCurrent();
			state.current = { requestId, model, counters };
			return { kind: "usage", ...(cwd ? { cwd } : {}) };
		},

		entries() {
			const totals = new Map<string, ClaudeUsageCounters>();
			for (const [model, c] of Object.entries(state.models)) totals.set(model, { ...c });
			if (state.current) {
				const into = totals.get(state.current.model) ?? zero();
				for (const key of Object.keys(into) as (keyof ClaudeUsageCounters)[]) {
					into[key] += state.current.counters[key];
				}
				totals.set(state.current.model, into);
			}
			return [...totals].map(([model, c]) => ({
				model,
				runKey: CLAUDE_TRANSCRIPT_RUN_KEY,
				input: c.input,
				cachedInput: c.cacheRead,
				cacheWrite5m: c.cacheWrite5m,
				cacheWrite1h: c.cacheWrite1h,
				output: c.output,
			}));
		},

		state: () => JSON.parse(JSON.stringify(state)) as ClaudeTranscriptUsageState,
		skipped: () => skippedLines,
	};
}
