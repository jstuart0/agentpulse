import { type LlmUsage, type ProviderKind, modelIdMatcher } from "./types.js";

/** Cents per million tokens; a rate may be fractional (Mistral's rows are). */
interface ModelRate {
	/** cents per 1M input tokens */
	inputPer1M: number;
	/** cents per 1M output tokens */
	outputPer1M: number;
	/** cents per 1M cached-read tokens (Anthropic); falls back to input price */
	cacheReadPer1M?: number;
	/**
	 * A higher rate for the whole call once the prompt (input, cache writes and cache reads)
	 * is larger than `aboveTokens`.
	 */
	longPrompt?: { aboveTokens: number; rate: Omit<ModelRate, "longPrompt"> };
}

// Anthropic rows follow the public pricing page (checked 2026-12-19); the other providers' rates are
// approximate list prices as of early 2026. Keep them in code, not DB — this is a read-only reference
// table we update via commits. When a model isn't listed we fall back to a moderate estimate and mark
// the line as estimated so UI can warn the user.
const MODEL_RATES: Array<{ match: RegExp; rate: ModelRate; display?: true }> = [
	// Anthropic — most-specific-first, because none of these patterns is end-anchored: a generic
	// `/^claude-opus-5/` also matches "claude-opus-5-5", and the claude-*-5 patterns must precede the
	// claude-*-4 patterns below (`/^claude-haiku-4[^-]*/` prefix-matches "claude-haiku-4-5" too). Within
	// a family the point release is listed before the bare name. Listing order is load-bearing, not
	// stylistic.
	{
		// $2 / $10, cache hit 0.05x input. Must precede claude-sonnet-5 below.
		match: modelIdMatcher("claude-sonnet-5-5"),
		display: true,
		rate: { inputPer1M: 200, outputPer1M: 1000, cacheReadPer1M: 10 },
	},
	{
		// $2 / $10, cache hit 0.1x input (the introductory price became the standard one).
		match: modelIdMatcher("claude-sonnet-5"),
		display: true,
		rate: { inputPer1M: 200, outputPer1M: 1000, cacheReadPer1M: 20 },
	},
	{
		// $8 / $40, cache hit 0.025x input. modelIdMatcher keeps a dated Fable 5 snapshot
		// ("claude-fable-5-20260801") out of this row, and an unlisted point release ("claude-fable-5-10",
		// "claude-haiku-5-50") out of its neighbour's: it falls to the logged fallback instead.
		match: modelIdMatcher("claude-fable-5-2"),
		display: true,
		rate: { inputPer1M: 800, outputPer1M: 4000, cacheReadPer1M: 20 },
	},
	{
		// $10 / $50, cache hit 0.025x input. Must precede claude-fable-5.
		match: modelIdMatcher("claude-fable-5-1"),
		display: true,
		rate: { inputPer1M: 1000, outputPer1M: 5000, cacheReadPer1M: 25 },
	},
	{
		// $10 / $50, cache hit 0.1x input.
		match: modelIdMatcher("claude-fable-5"),
		display: true,
		rate: { inputPer1M: 1000, outputPer1M: 5000, cacheReadPer1M: 100 },
	},
	{
		// Mythos 5.2, 5.1 and 5 share the Fable prices of the same number (limited availability).
		match: modelIdMatcher("claude-mythos-5-2"),
		display: true,
		rate: { inputPer1M: 800, outputPer1M: 4000, cacheReadPer1M: 20 },
	},
	{
		match: modelIdMatcher("claude-mythos-5-1"),
		display: true,
		rate: { inputPer1M: 1000, outputPer1M: 5000, cacheReadPer1M: 25 },
	},
	{
		match: modelIdMatcher("claude-mythos-5"),
		display: true,
		rate: { inputPer1M: 1000, outputPer1M: 5000, cacheReadPer1M: 100 },
	},
	{
		// $4 / $20, cache hit 0.05x input. Must precede claude-opus-5.
		match: modelIdMatcher("claude-opus-5-5"),
		display: true,
		rate: { inputPer1M: 400, outputPer1M: 2000, cacheReadPer1M: 20 },
	},
	{
		// $5 / $25, cache hit 0.1x input.
		match: modelIdMatcher("claude-opus-5"),
		display: true,
		rate: { inputPer1M: 500, outputPer1M: 2500, cacheReadPer1M: 50 },
	},
	{
		// List price $0.10 / $0.50 per 1M up to a 100K-token prompt, $0.50 / $2.50 beyond (the prompt
		// counts input, cache writes and cache reads). Cache hits $0.01 / $0.05.
		match: modelIdMatcher("claude-haiku-5-5"),
		display: true,
		rate: {
			inputPer1M: 10,
			outputPer1M: 50,
			cacheReadPer1M: 1,
			longPrompt: {
				aboveTokens: 100_000,
				rate: { inputPer1M: 50, outputPer1M: 250, cacheReadPer1M: 5 },
			},
		},
	},
	{
		// Opus 4.5 to 4.8 are $5 / $25 (Opus 4 and 4.1 stay $15 / $75 below). Must precede
		// claude-opus-4[^-]* below, which would otherwise take them.
		match: /^claude-opus-4-[5-8](?:-\d{8})?$/,
		rate: { inputPer1M: 500, outputPer1M: 2500, cacheReadPer1M: 50 },
	},
	{
		// Must precede claude-haiku-4[^-]* below — see the ordering note above.
		match: /^claude-haiku-4-5/,
		rate: { inputPer1M: 100, outputPer1M: 500, cacheReadPer1M: 10 },
	},
	{
		match: /^claude-opus-4[^-]*/,
		rate: { inputPer1M: 1500, outputPer1M: 7500, cacheReadPer1M: 150 },
	},
	{
		match: /^claude-sonnet-4[^-]*/,
		rate: { inputPer1M: 300, outputPer1M: 1500, cacheReadPer1M: 30 },
	},
	{
		match: /^claude-haiku-4[^-]*/,
		rate: { inputPer1M: 80, outputPer1M: 400, cacheReadPer1M: 8 },
	},
	// OpenAI — most-specific-first: /^gpt-5/ and /^o3/ below aren't
	// end-anchored either, so the -nano/-mini/-mini variants must precede
	// their generic parent pattern (same ordering hazard as Anthropic above).
	{
		match: /^gpt-5-nano/,
		rate: { inputPer1M: 5, outputPer1M: 40, cacheReadPer1M: 1 },
	},
	{
		match: /^gpt-5-mini/,
		rate: { inputPer1M: 25, outputPer1M: 200, cacheReadPer1M: 3 },
	},
	{
		// Also covers gpt-5-codex / dated gpt-5.x variants.
		match: /^gpt-5/,
		rate: { inputPer1M: 125, outputPer1M: 1000, cacheReadPer1M: 13 },
	},
	{
		match: /^o4-mini/,
		rate: { inputPer1M: 110, outputPer1M: 440, cacheReadPer1M: 11 },
	},
	{
		// Must precede /^o3/ below — same ordering hazard as gpt-5-nano/-mini.
		match: /^o3-mini/,
		rate: { inputPer1M: 110, outputPer1M: 440, cacheReadPer1M: 11 },
	},
	{
		match: /^o3/,
		rate: { inputPer1M: 200, outputPer1M: 800, cacheReadPer1M: 20 },
	},
	{ match: /^gpt-4o-mini/, rate: { inputPer1M: 15, outputPer1M: 60 } },
	{ match: /^gpt-4o/, rate: { inputPer1M: 250, outputPer1M: 1000 } },
	{ match: /^gpt-4\.1/, rate: { inputPer1M: 200, outputPer1M: 800 } },
	// Google
	{ match: /^gemini-1\.5-flash/, rate: { inputPer1M: 8, outputPer1M: 30 } },
	{ match: /^gemini-1\.5-pro/, rate: { inputPer1M: 125, outputPer1M: 500 } },
	{ match: /^gemini-2/, rate: { inputPer1M: 100, outputPer1M: 400 } },
	// Mistral AI, USD per 1M tokens as cents. Checked 2026-12-19 against
	// docs.mistral.ai/inference/pricing: Small 4 (mistral-small-2603 and the
	// -latest alias) $0.15 in / $0.60 out; Large 4 (mistral-large-latest)
	// $0.70 in / $2.10 out. NOT on that page, carried from earlier public
	// lists and unverified today: Small 2501-2506 ($0.10/$0.30), Large 2 2407
	// and 2411 ($2/$6), Large 3 2512 ($0.50/$1.50, the figure mistral.ai/pricing
	// gives for an unversioned "Mistral Large"), Nemo ($0.15/$0.15).
	// Older releases precede the current aliases.
	// Also checked 2026-12-19: Large 4 cached input $0.07; Mistral 5 Nano
	// ($0.105 / $0.0125 cached / $0.30) and Mistral 5 Flash ($0.21 / $0.025 /
	// $0.60), both public preview since 2026-12-17 (docs.mistral.ai release notes).
	// The long aliases /v1/models returns (mistral-small-3-2-25-06) come first.
	{
		match: /^mistral-5-(?:0-)?nano/,
		rate: { inputPer1M: 10.5, outputPer1M: 30, cacheReadPer1M: 1.25 },
	},
	{
		match: /^mistral-5-(?:0-)?flash/,
		rate: { inputPer1M: 21, outputPer1M: 60, cacheReadPer1M: 2.5 },
	},
	{ match: /^mistral-small-3(?:-\d)?-25-\d{2}$/, rate: { inputPer1M: 10, outputPer1M: 30 } },
	{ match: /^mistral-small-25\d{2}$/, rate: { inputPer1M: 10, outputPer1M: 30 } },
	{ match: /^mistral-small(?:-|$)/, rate: { inputPer1M: 15, outputPer1M: 60 } },
	{ match: /^mistral-large-24\d{2}$/, rate: { inputPer1M: 200, outputPer1M: 600 } },
	{ match: /^mistral-large-(?:2512|3-25-12)$/, rate: { inputPer1M: 50, outputPer1M: 150 } },
	{
		match: /^mistral-large(?:-|$)/,
		rate: { inputPer1M: 70, outputPer1M: 210, cacheReadPer1M: 7 },
	},
	{ match: /^(?:open-)?mistral-nemo(?:-|$)/, rate: { inputPer1M: 15, outputPer1M: 15 } },
	// Cohere
	{ match: /^command-r-plus/, rate: { inputPer1M: 250, outputPer1M: 1000 } },
	{ match: /^command-r/, rate: { inputPer1M: 15, outputPer1M: 60 } },
];

/** Anthropic cache-write prices relative to the input rate, by cache lifetime. */
const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;

/** Local/self-hosted kinds assumed free. */
const FREE_KINDS: readonly ProviderKind[] = ["openai_compatible"] as const;

// Decision 1: an unknown model in 2026 is far more likely sonnet-class than
// gpt-4o-mini-class. Raised from the original 50c/200c estimate (with no
// cache-read price at all) so unmatched models can't silently under-trip
// the daily spend cap — same "err on the side of spend slightly more"
// philosophy as the rounding below.
const FALLBACK_RATE: ModelRate = { inputPer1M: 300, outputPer1M: 1500, cacheReadPer1M: 30 };

// Log-once per unmatched model name so fallback pricing is visible without
// spamming logs on every completion. Module-level and independent of any
// other log-once set in the codebase (e.g. the normalizer's unknown-event
// set) — deliberately not shared via a helper.
const warnedFallbackModels = new Set<string>();

/**
 * Compute cents charged for a completion. Returns 0 for local models.
 * When the model isn't in the rate table, uses the Decision 1 fallback rate
 * (see FALLBACK_RATE) so the cap math still engages, and logs once per
 * distinct unmatched model name.
 */
export function priceCompletion(kind: ProviderKind, model: string, usage: LlmUsage): number {
	if (FREE_KINDS.includes(kind)) return 0;

	const matched = MODEL_RATES.find((r) => r.match.test(model))?.rate;
	if (!matched && !warnedFallbackModels.has(model)) {
		warnedFallbackModels.add(model);
		console.warn(JSON.stringify({ kind: "pricing_fallback_used", model }));
	}
	const baseRate = matched ?? FALLBACK_RATE;
	const cacheReadTokens = usage.cacheReadTokens ?? 0;
	const promptTokens = usage.inputTokens + (usage.cacheWriteTokens ?? 0) + cacheReadTokens;
	const rate =
		baseRate.longPrompt && promptTokens > baseRate.longPrompt.aboveTokens
			? baseRate.longPrompt.rate
			: baseRate;

	// Anthropic reports `input_tokens` WITHOUT the cached tokens (cache reads and cache creation are
	// separate counters), so nothing is subtracted and cache creation is billed at 1.25x the input
	// rate. OpenAI-style usage reports cached tokens INSIDE the prompt count, so they come off the
	// input line; the floor at zero stops malformed usage (more cache reads than input) from
	// discounting the call below the cache-read-alone cost. Only the Anthropic adapter maps cache
	// counters today; the OpenAI-style branch is for an adapter that later maps `cached_tokens`.
	const anthropicStyle = kind === "anthropic";
	const inputTokens = anthropicStyle
		? usage.inputTokens
		: Math.max(0, usage.inputTokens - cacheReadTokens);
	const inputCost = (inputTokens * rate.inputPer1M) / 1_000_000;
	// Cache writes are 1.25x input for the 5-minute cache and 2x for the 1-hour cache. Without a
	// split, every write is billed as 5-minute; the split is clamped to the total it is a part of.
	const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
	const cacheWrite1h = Math.min(Math.max(0, usage.cacheWrite1hTokens ?? 0), cacheWriteTokens);
	const cacheWriteCost = anthropicStyle
		? (((cacheWriteTokens - cacheWrite1h) * CACHE_WRITE_5M_MULTIPLIER +
				cacheWrite1h * CACHE_WRITE_1H_MULTIPLIER) *
				rate.inputPer1M) /
			1_000_000
		: 0;
	const cacheCost =
		rate.cacheReadPer1M && cacheReadTokens
			? (cacheReadTokens * rate.cacheReadPer1M) / 1_000_000
			: 0;
	const outputCost = (usage.outputTokens * rate.outputPer1M) / 1_000_000;

	// Round up — err on the side of "spend slightly more than advertised"
	// so we never undercharge and miss a cap.
	return Math.ceil(inputCost + cacheWriteCost + cacheCost + outputCost);
}

/** Normalized counters of one usage row (Anthropic-style: `inputTokens` is uncached input). */
export interface UsageCostInput {
	inputTokens: number;
	cacheReadTokens: number;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	outputTokens: number;
}

export const USAGE_COST_MAX_MICRO_USD = 1_000_000_000_000;

/**
 * A display estimate in millionths of a dollar, or null. Prices only rows marked `display: true` (an
 * exact matcher plus a checked date); there is no fallback rate and nothing is logged. `lowerBound` is
 * true for a model with a long-prompt tier, because usage is totalled per row, not per request, so a
 * request that crossed the tier is billed at the lower rate. Cache writes are 1.25x (5 minutes) and 2x
 * (1 hour) the input rate. The result is clamped to [0, USAGE_COST_MAX_MICRO_USD].
 */
export function estimateUsageCostMicroUsd(
	model: string,
	u: UsageCostInput,
): { microUsd: number; lowerBound: boolean } | null {
	const row = MODEL_RATES.find((r) => r.match.test(model));
	if (!row?.display) return null;
	const rate = row.rate;
	// cents per 1M tokens -> micro-USD per token is cents * 10_000 / 1_000_000 = cents / 100.
	const perToken = (centsPer1M: number) => centsPer1M / 100;
	const cost =
		u.inputTokens * perToken(rate.inputPer1M) +
		u.cacheReadTokens * perToken(rate.cacheReadPer1M ?? rate.inputPer1M) +
		u.cacheWrite5mTokens * perToken(rate.inputPer1M) * CACHE_WRITE_5M_MULTIPLIER +
		u.cacheWrite1hTokens * perToken(rate.inputPer1M) * CACHE_WRITE_1H_MULTIPLIER +
		u.outputTokens * perToken(rate.outputPer1M);
	const microUsd = Math.min(USAGE_COST_MAX_MICRO_USD, Math.max(0, Math.floor(cost)));
	return { microUsd, lowerBound: rate.longPrompt !== undefined };
}
