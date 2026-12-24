/**
 * Per-session token usage: the wire contract, the report parser and the Codex rollout accumulator
 * (AGEN-164). Imports nothing from src/server. A report carries model ids and integers only, never text.
 *
 * Merge modes (parent plan, Decision 5): `cumulative` reports carry running totals and are max-merged per
 * (session, model, run key); `additive` reports carry one process's own totals and are added once, guarded
 * by a receipt keyed by the run key.
 */

import type { SupervisorRateLimitWindow, SupervisorRateLimits } from "./types.js";

export const USAGE_AGENTS = ["claude_code", "codex_cli"] as const;
export type UsageAgent = (typeof USAGE_AGENTS)[number];
export const USAGE_ACCOUNTINGS = ["anthropic", "openai"] as const;
export type UsageAccounting = (typeof USAGE_ACCOUNTINGS)[number];
export const USAGE_MERGES = ["cumulative", "additive"] as const;
export type UsageMerge = (typeof USAGE_MERGES)[number];
export const USAGE_SOURCES = [
	"codex_observer",
	"codex_managed",
	"claude_stream",
	"claude_headless",
	"claude_relay",
] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** Source families (Decision 17): the same family max-merges on a key conflict, another family is dropped. */
export const USAGE_FAMILIES: Record<UsageSource, "codex" | "claude_managed" | "claude_observed"> = {
	codex_observer: "codex",
	codex_managed: "codex",
	claude_stream: "claude_managed",
	claude_headless: "claude_managed",
	claude_relay: "claude_observed",
};

/** The run key of the row additive reports are added into. `~` is outside the sender grammar. */
export const ADDITIVE_RUN_KEY = "~additive";
export const USAGE_COUNTER_MAX = 100_000_000_000;
export const USAGE_MAX_ENTRIES = 8;
export const USAGE_MAX_MODELS_PER_SESSION = 16;
export const USAGE_MAX_ROWS_PER_SESSION = 32;
export const USAGE_OBSERVED_PAST_MS = 25 * 60 * 60 * 1000;
export const USAGE_OBSERVED_FUTURE_MS = 5 * 60 * 1000;

export interface UsageEntryV1 {
	model: string;
	runKey: string;
	input: number;
	cachedInput?: number | null;
	cacheWrite5m?: number | null;
	cacheWrite1h?: number | null;
	output: number;
	reasoning?: number | null;
	contextTokens?: number | null;
	contextWindow?: number | null;
}

export interface UsageReportV1 {
	v: 1;
	agent: UsageAgent;
	accounting: UsageAccounting;
	merge: UsageMerge;
	observedAt?: string;
	models: UsageEntryV1[];
}

export interface UsageRouteBody {
	session_id: string;
	usage: UsageReportV1;
}

/** One entry after normalization: stored columns, `inputTokens` is uncached input. */
export interface NormalizedUsageEntry {
	model: string;
	runKey: string;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	contextTokens: number | null;
	contextWindow: number | null;
}

export interface ParsedUsageReport {
	agent: UsageAgent;
	accounting: UsageAccounting;
	merge: UsageMerge;
	observedAt: string | null;
	entries: NormalizedUsageEntry[];
}

export type UsageParseResult =
	| { report: ParsedUsageReport; entryRefusals: number }
	| { refused: string };

const ENVELOPE_KEYS = new Set(["v", "agent", "accounting", "merge", "observedAt", "models"]);
const ENTRY_KEYS = new Set([
	"model",
	"runKey",
	"input",
	"cachedInput",
	"cacheWrite5m",
	"cacheWrite1h",
	"output",
	"reasoning",
	"contextTokens",
	"contextWindow",
]);

/** `claude-opus-4-6[1m]` becomes `claude-opus-4-6`. */
export function normalizeUsageModel(model: string): string {
	return model.replace(/\[[^\]]*\]$/, "");
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isCounter(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= USAGE_COUNTER_MAX;
}

/** absent and null mean "not reported"; anything else must be a counter. */
function optionalCounter(v: unknown): number | null | "bad" {
	if (v === undefined || v === null) return null;
	return isCounter(v) ? v : "bad";
}

function normalizeEntry(
	raw: unknown,
	accounting: UsageAccounting,
	isCleanName: (v: string) => boolean,
): NormalizedUsageEntry | null {
	if (!isRecord(raw)) return null;
	for (const k of Object.keys(raw)) if (!ENTRY_KEYS.has(k)) return null;
	if (typeof raw.model !== "string" || typeof raw.runKey !== "string") return null;
	const model = normalizeUsageModel(raw.model);
	if (!isCleanName(model) || !isCleanName(raw.runKey)) return null;
	if (!isCounter(raw.input) || !isCounter(raw.output)) return null;
	const cached = optionalCounter(raw.cachedInput);
	const w5 = optionalCounter(raw.cacheWrite5m);
	const w1 = optionalCounter(raw.cacheWrite1h);
	const reasoning = optionalCounter(raw.reasoning);
	const ctx = optionalCounter(raw.contextTokens);
	const win = optionalCounter(raw.contextWindow);
	if ([cached, w5, w1, reasoning, ctx, win].includes("bad")) return null;
	const cachedN = cached as number | null;
	// OpenAI counts cached tokens inside `input`; a cached count above it is a malformed report.
	if (accounting === "openai" && cachedN !== null && cachedN > raw.input) return null;
	const inputTokens = accounting === "openai" ? Math.max(0, raw.input - (cachedN ?? 0)) : raw.input;
	return {
		model,
		runKey: raw.runKey,
		inputTokens,
		cacheReadTokens: cachedN ?? 0,
		cacheWrite5mTokens: (w5 as number | null) ?? 0,
		cacheWrite1hTokens: (w1 as number | null) ?? 0,
		outputTokens: raw.output,
		reasoningTokens: (reasoning as number | null) ?? 0,
		contextTokens: ctx as number | null,
		contextWindow: win as number | null,
	};
}

/**
 * Envelope problems refuse the report; a bad entry is dropped and counted (Decision 20). `isCleanName`
 * is the server's ingest name rule (grammar and "redaction leaves it unchanged"), injected so this module
 * needs no server import.
 */
export function parseUsageReport(
	value: unknown,
	nowMs: number,
	isCleanName: (v: string) => boolean,
): UsageParseResult {
	if (!isRecord(value)) return { refused: "not_object" };
	for (const k of Object.keys(value)) if (!ENVELOPE_KEYS.has(k)) return { refused: "unknown_key" };
	if (value.v !== 1) return { refused: "version" };
	if (!USAGE_AGENTS.includes(value.agent as UsageAgent)) return { refused: "agent" };
	if (!USAGE_ACCOUNTINGS.includes(value.accounting as UsageAccounting)) {
		return { refused: "accounting" };
	}
	if (!USAGE_MERGES.includes(value.merge as UsageMerge)) return { refused: "merge" };
	if (!Array.isArray(value.models) || value.models.length > USAGE_MAX_ENTRIES) {
		return { refused: "models" };
	}
	const accounting = value.accounting as UsageAccounting;
	let observedAt: string | null = null;
	if (typeof value.observedAt === "string") {
		const t = Date.parse(value.observedAt);
		if (
			Number.isFinite(t) &&
			t >= nowMs - USAGE_OBSERVED_PAST_MS &&
			t <= nowMs + USAGE_OBSERVED_FUTURE_MS
		) {
			observedAt = new Date(t).toISOString();
		}
	}
	const entries: NormalizedUsageEntry[] = [];
	const seen = new Set<string>();
	let entryRefusals = 0;
	for (const raw of value.models) {
		const entry = normalizeEntry(raw, accounting, isCleanName);
		const key = entry ? `${entry.model}\u0000${entry.runKey}` : "";
		if (!entry || seen.has(key)) {
			entryRefusals += 1;
			continue;
		}
		seen.add(key);
		entries.push(entry);
	}
	return {
		report: {
			agent: value.agent as UsageAgent,
			accounting,
			merge: value.merge as UsageMerge,
			observedAt,
			entries,
		},
		entryRefusals,
	};
}

// ---- Codex rate-limit windows ----------------------------------------------------------------

export type RateLimitWindow = SupervisorRateLimitWindow;
export type { SupervisorRateLimits };

const DAY_MS = 86_400_000;
const WINDOW_MINUTES_MAX = 50_400;
const PREFERRED_WINDOWS = [300, 10_080];

function parseWindow(raw: unknown, nowMs: number, lineMs: number): RateLimitWindow | null {
	if (!isRecord(raw)) return null;
	const minutes = raw.window_minutes;
	if (typeof minutes !== "number" || !Number.isInteger(minutes)) return null;
	if (minutes < 1 || minutes > WINDOW_MINUTES_MAX) return null;
	const pct = raw.used_percent;
	if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
	let resetsMs: number | null = null;
	if (typeof raw.resets_at === "number" && Number.isFinite(raw.resets_at)) {
		resetsMs = raw.resets_at * 1000;
	} else if (typeof raw.resets_in_seconds === "number" && Number.isFinite(raw.resets_in_seconds)) {
		resetsMs = lineMs + raw.resets_in_seconds * 1000;
	}
	if (resetsMs !== null && (resetsMs < nowMs - DAY_MS || resetsMs > nowMs + 31 * DAY_MS)) {
		resetsMs = null;
	}
	return {
		windowMinutes: minutes,
		usedPercent: Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10,
		resetsAt: resetsMs === null ? null : new Date(resetsMs).toISOString(),
	};
}

/** A Codex `rate_limits` object to at most two validated windows (300 and 10080 preferred), or null. */
export function normalizeCodexRateLimits(
	raw: unknown,
	nowMs: number,
	lineMs: number,
): SupervisorRateLimits | null {
	if (!isRecord(raw)) return null;
	if (lineMs < nowMs - 7 * DAY_MS || lineMs > nowMs + USAGE_OBSERVED_FUTURE_MS) return null;
	const windows: RateLimitWindow[] = [];
	for (const key of ["primary", "secondary"]) {
		const w = parseWindow(raw[key], nowMs, lineMs);
		if (w && !windows.some((x) => x.windowMinutes === w.windowMinutes)) windows.push(w);
	}
	if (windows.length === 0) return null;
	windows.sort((a, b) => {
		const pa = PREFERRED_WINDOWS.indexOf(a.windowMinutes);
		const pb = PREFERRED_WINDOWS.indexOf(b.windowMinutes);
		return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
	});
	return { observedAt: new Date(lineMs).toISOString(), windows: windows.slice(0, 2) };
}

/** Windows equal ignoring `observedAt`. */
export function sameRateWindows(a: SupervisorRateLimits | null, b: SupervisorRateLimits | null) {
	if (a === null || b === null) return a === b;
	if (a.windows.length !== b.windows.length) return false;
	return a.windows.every((w, i) => {
		const o = b.windows[i];
		return (
			o !== undefined &&
			o.windowMinutes === w.windowMinutes &&
			o.usedPercent === w.usedPercent &&
			o.resetsAt === w.resetsAt
		);
	});
}

// ---- Codex rollout accumulator -----------------------------------------------------------------

interface Counters {
	input: number;
	cached: number;
	output: number;
	reasoning: number;
}
export interface CodexUsageState {
	v: 1;
	sessionModel: string | null;
	turnModel: string | null;
	last: Counters | null;
	perModel: Record<string, Counters>;
	contextTokens: number | null;
	contextWindow: number | null;
}

const MODEL_GRAMMAR = /^[A-Za-z0-9_.:/@+-]{1,128}$/;
export const CODEX_USAGE_MAX_MODELS = 8;
const UNKNOWN_MODEL = "unknown";
export const CODEX_RUN_KEY = "thread";

function cleanModel(v: unknown): string | null {
	if (typeof v !== "string") return null;
	const m = normalizeUsageModel(v);
	return MODEL_GRAMMAR.test(m) ? m : null;
}

function readCounters(raw: unknown): Counters | null {
	if (!isRecord(raw)) return null;
	const get = (k: string): number | null => {
		const v = raw[k];
		return isCounter(v) ? v : null;
	};
	const input = get("input_tokens");
	const output = get("output_tokens");
	if (input === null || output === null) return null;
	return {
		input,
		output,
		cached: get("cached_input_tokens") ?? 0,
		reasoning: get("reasoning_output_tokens") ?? 0,
	};
}

function emptyCounters(): Counters {
	return { input: 0, cached: 0, output: 0, reasoning: 0 };
}

function validState(raw: unknown): CodexUsageState | null {
	if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.perModel)) return null;
	const perModel: Record<string, Counters> = {};
	const names = Object.keys(raw.perModel);
	if (names.length > CODEX_USAGE_MAX_MODELS) return null;
	for (const name of names) {
		if (!MODEL_GRAMMAR.test(name)) return null;
		const c = readCounters({
			input_tokens: (raw.perModel[name] as Record<string, unknown>)?.input,
			output_tokens: (raw.perModel[name] as Record<string, unknown>)?.output,
			cached_input_tokens: (raw.perModel[name] as Record<string, unknown>)?.cached,
			reasoning_output_tokens: (raw.perModel[name] as Record<string, unknown>)?.reasoning,
		});
		if (!c) return null;
		perModel[name] = c;
	}
	let last: Counters | null = null;
	if (raw.last !== null && raw.last !== undefined) {
		const l = raw.last as Record<string, unknown>;
		last = readCounters({
			input_tokens: l.input,
			output_tokens: l.output,
			cached_input_tokens: l.cached,
			reasoning_output_tokens: l.reasoning,
		});
		if (!last) return null;
	}
	const optNum = (v: unknown) => (isCounter(v) ? v : null);
	return {
		v: 1,
		sessionModel: cleanModel(raw.sessionModel),
		turnModel: cleanModel(raw.turnModel),
		last,
		perModel,
		contextTokens: optNum(raw.contextTokens),
		contextWindow: optNum(raw.contextWindow),
	};
}

export interface CodexUsageAccumulator {
	/** Feed one rollout line (already JSON-parsed). `lineMs` is the line's own time, else now. */
	feed(entry: { type?: string; timestamp?: unknown; payload?: unknown }, nowMs: number): void;
	/** Cumulative per-model entries (`runKey: "thread"`), openai accounting. */
	entries(): UsageEntryV1[];
	rateLimits(): SupervisorRateLimits | null;
	state(): CodexUsageState;
	/** How many counter decreases set a new baseline. */
	rebaselines(): number;
	/** How many models past the bound were dropped. */
	modelsDropped(): number;
}

/**
 * Follows parent Decision 6: each increase of `total_token_usage` is attributed to the latest turn model
 * (else the session_meta model, else `unknown`); a decrease sets a new baseline and adds nothing; the
 * state resets at each session_meta. Reads numeric keys and model ids only.
 */
export function createCodexUsageAccumulator(initial?: unknown): CodexUsageAccumulator {
	let st: CodexUsageState = validState(initial) ?? {
		v: 1,
		sessionModel: null,
		turnModel: null,
		last: null,
		perModel: {},
		contextTokens: null,
		contextWindow: null,
	};
	let rates: SupervisorRateLimits | null = null;
	let rebaselined = 0;
	let dropped = 0;

	const currentModel = () => st.turnModel ?? st.sessionModel ?? UNKNOWN_MODEL;

	function bucket(model: string): Counters | null {
		const existing = st.perModel[model];
		if (existing) return existing;
		if (Object.keys(st.perModel).length >= CODEX_USAGE_MAX_MODELS) {
			dropped += 1;
			return null;
		}
		const fresh = emptyCounters();
		st.perModel[model] = fresh;
		return fresh;
	}

	function onTokenCount(p: Record<string, unknown>, nowMs: number, lineMs: number) {
		const info = p.info;
		if (isRecord(info)) {
			const total = readCounters(info.total_token_usage);
			if (total) {
				const prev = st.last;
				const decreased =
					prev !== null &&
					(total.input < prev.input ||
						total.output < prev.output ||
						total.cached < prev.cached ||
						total.reasoning < prev.reasoning);
				if (decreased) {
					rebaselined += 1;
				} else {
					const b = bucket(currentModel());
					if (b) {
						b.input += total.input - (prev?.input ?? 0);
						b.cached += total.cached - (prev?.cached ?? 0);
						b.output += total.output - (prev?.output ?? 0);
						b.reasoning += total.reasoning - (prev?.reasoning ?? 0);
					}
				}
				st.last = total;
			}
			const lastTurn = readCounters(info.last_token_usage);
			if (lastTurn) st.contextTokens = lastTurn.input;
			if (isCounter(info.model_context_window)) st.contextWindow = info.model_context_window;
		}
		const rl = normalizeCodexRateLimits(p.rate_limits, nowMs, lineMs);
		if (rl && (rates === null || rl.observedAt >= rates.observedAt)) rates = rl;
	}

	return {
		feed(entry, nowMs) {
			const payload = isRecord(entry.payload) ? entry.payload : null;
			if (!payload) return;
			let lineMs = nowMs;
			if (typeof entry.timestamp === "string") {
				const t = Date.parse(entry.timestamp);
				if (Number.isFinite(t)) lineMs = t;
			}
			if (entry.type === "session_meta") {
				st = {
					v: 1,
					sessionModel: cleanModel(payload.model),
					turnModel: null,
					last: null,
					perModel: {},
					contextTokens: null,
					contextWindow: null,
				};
			} else if (entry.type === "turn_context") {
				const m = cleanModel(payload.model);
				if (m) st.turnModel = m;
			} else if (entry.type === "event_msg" && payload.type === "token_count") {
				onTokenCount(payload, nowMs, lineMs);
			}
		},
		entries() {
			const cur = currentModel();
			return Object.entries(st.perModel).map(([model, c]) => {
				const e: UsageEntryV1 = {
					model,
					runKey: CODEX_RUN_KEY,
					input: c.input,
					cachedInput: Math.min(c.cached, c.input),
					output: c.output,
					reasoning: c.reasoning,
				};
				if (model === cur) {
					if (st.contextTokens !== null) e.contextTokens = st.contextTokens;
					if (st.contextWindow !== null) e.contextWindow = st.contextWindow;
				}
				return e;
			});
		},
		rateLimits: () => rates,
		state: () => structuredClone(st),
		rebaselines: () => rebaselined,
		modelsDropped: () => dropped,
	};
}

/** The server feature a supervisor reads before it posts usage (register and heartbeat answers). */
export const SESSION_USAGE_SERVER_FEATURE = "session_usage";
