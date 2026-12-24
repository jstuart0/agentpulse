/**
 * Token usage out of a Claude `result` frame (AGEN-164, managed plan). Only `result.modelUsage` is read, and
 * only through an allowlist of its integer fields: no text, no `costUSD` (the server prices), no model
 * metadata beyond the id. A result with no usable model entry yields nothing.
 */
import type { UsageEntryV1, UsageRouteBody } from "../../shared/agent-usage.js";
import {
	USAGE_COUNTER_MAX,
	USAGE_MAX_ENTRIES,
	normalizeUsageModel,
} from "../../shared/agent-usage.js";

const MODEL_PATTERN = /^[A-Za-z0-9_.:/@+-]{1,128}$/;

function counter(v: unknown): number | null {
	return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= USAGE_COUNTER_MAX
		? v
		: null;
}

function optional(v: unknown): number | undefined {
	const n = counter(v);
	return n === null ? undefined : n;
}

/** The report entries a result frame carries, one per model, under `runKey`. */
export function usageEntriesFromResult(result: unknown, runKey: string): UsageEntryV1[] {
	if (typeof result !== "object" || result === null) return [];
	const usage = (result as Record<string, unknown>).modelUsage;
	if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return [];
	const entries: UsageEntryV1[] = [];
	for (const [rawModel, raw] of Object.entries(usage)) {
		if (entries.length >= USAGE_MAX_ENTRIES) break;
		if (typeof raw !== "object" || raw === null) continue;
		const row = raw as Record<string, unknown>;
		const model = normalizeUsageModel(rawModel);
		const input = counter(row.inputTokens);
		const output = counter(row.outputTokens);
		if (!MODEL_PATTERN.test(model) || input === null || output === null) continue;
		const cachedInput = optional(row.cacheReadInputTokens);
		const cacheWrite5m = optional(row.cacheCreationEphemeral5mInputTokens);
		const cacheWrite1h = optional(row.cacheCreationEphemeral1hInputTokens);
		const reasoning = optional(row.thinkingTokens);
		const contextWindow = optional(row.contextWindow);
		entries.push({
			model,
			runKey,
			input,
			output,
			...(cachedInput !== undefined ? { cachedInput } : {}),
			...(cacheWrite5m !== undefined ? { cacheWrite5m } : {}),
			...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
			...(reasoning !== undefined ? { reasoning } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
		});
	}
	return entries;
}

/** The route body for a result, or null when it carries no usable usage. */
export function claudeUsageBody(
	sessionId: string,
	result: unknown,
	merge: "cumulative" | "additive",
	runKey: string,
): UsageRouteBody | null {
	const models = usageEntriesFromResult(result, runKey);
	if (models.length === 0) return null;
	return {
		session_id: sessionId,
		usage: { v: 1, agent: "claude_code", accounting: "anthropic", merge, models },
	};
}
