/**
 * Shared types across LLM provider adapters.
 *
 * The adapter surface is deliberately minimal: give me a system prompt,
 * a dynamic transcript, and a model; return text plus usage.
 * Anything provider-specific (prompt caching, streaming chunks, tool
 * use) stays inside the adapter.
 */

// Canonical const + derived type live in src/shared/types.ts so server
// and client agree on the kind list. Imported + re-exported here so
// adapter code can keep its existing `from "./types"` imports.
import type { ProviderKind } from "../../../../shared/types.js";
import { readErrorBody } from "../http.js";

export { KNOWN_PROVIDER_KINDS } from "../../../../shared/types.js";
export type { ProviderKind };

export interface LlmRequest {
	/** Stable across a session — candidate for provider prompt caching. */
	systemPrompt: string;
	/** Dynamic per-turn body: transcript excerpt, trigger metadata, schema. */
	transcriptPrompt: string;
	/** Model identifier as the provider expects it. */
	model: string;
	/** Max tokens to generate. Default 1024 — enough for a JSON decision. */
	maxTokens?: number;
	/** Sampling temperature. Default 0.2 — watcher wants stable output. */
	temperature?: number;
	/** Optional request timeout override (ms). Default 60s. */
	timeoutMs?: number;
	/** When true, hint the provider to skip any reasoning/thinking phase
	 *  (used for JSON-only classifier calls on local models like qwen3).
	 *  Adapter-specific: openai-compatible sets `reasoning_effort: "none"`. */
	disableReasoning?: boolean;
	/** Aborts the call when the caller no longer wants the answer. */
	signal?: AbortSignal;
}

export interface LlmUsage {
	inputTokens: number;
	outputTokens: number;
	/** Only populated by providers that report cache metrics. */
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/**
	 * The part of `cacheWriteTokens` written to the 1-hour cache (billed at 2x input, not the
	 * 5-minute 1.25x). Absent when the provider doesn't split writes by lifetime.
	 */
	cacheWrite1hTokens?: number;
	/** True when tokens were estimated from character count, not reported. */
	estimated: boolean;
}

/**
 * Why the provider stopped generating, normalised across adapters. An adapter
 * reports `other` for a missing, null or unknown provider value and never
 * invents `end`; callers act only on `length` and `refusal`.
 */
export type LlmStopReason = "end" | "length" | "refusal" | "other";

/**
 * Maps a provider's own stop value to an LlmStopReason. `table` lists the
 * values the adapter knows; anything else, including a missing or null value,
 * is `other` (D-M: an adapter never invents `end`).
 */
export function mapStopReason(
	raw: unknown,
	table: Readonly<Record<string, Exclude<LlmStopReason, "other">>>,
): LlmStopReason {
	if (typeof raw !== "string") return "other";
	return Object.hasOwn(table, raw) ? table[raw] : "other";
}

export interface LlmResponse {
	/** Raw text content returned by the model. */
	text: string;
	/**
	 * Optional so existing callers and fakes that build an LlmResponse
	 * literal keep compiling; every real adapter sets it.
	 */
	stopReason?: LlmStopReason;
	usage: LlmUsage;
	/** Full provider response — kept for debugging / audit trail. */
	rawResponse: unknown;
}

export type LlmErrorSubType =
	| "transient_rate_limit"
	| "transient_timeout"
	| "permanent_auth"
	| "permanent_validation"
	/** The provider answered, but with no answer text (e.g. all output went to reasoning). */
	| "empty_output"
	| "unknown";

export class LlmError extends Error {
	constructor(
		readonly subType: LlmErrorSubType,
		message: string,
		readonly status?: number,
		readonly cause?: unknown,
		/** True only when the call's own total deadline fired. */
		readonly deadline: boolean = false,
		/** What the provider reported for a call it answered but that yielded no usable text; it was billed. */
		readonly usage?: LlmUsage,
	) {
		super(message);
		this.name = "LlmError";
	}
}

/** Result of an error-normalization attempt against a fetch Response. */
export async function classifyHttpError(
	response: Response,
): Promise<{ subType: LlmErrorSubType; body: string; status: number }> {
	const body = await readErrorBody(response);
	const status = response.status;
	if (status === 401 || status === 403) {
		return { subType: "permanent_auth", body, status };
	}
	if (status === 400 || status === 404 || status === 422) {
		return { subType: "permanent_validation", body, status };
	}
	if (status === 408 || status === 429) {
		return { subType: "transient_rate_limit", body, status };
	}
	if (status >= 500) {
		return { subType: "transient_timeout", body, status };
	}
	return { subType: "unknown", body, status };
}

/**
 * One event from a streaming completion. Adapters emit zero or more
 * `delta` events followed by exactly one `done` event. Errors are
 * surfaced by throwing from the iterator, same as `complete`.
 */
export type LlmStreamEvent =
	| { kind: "delta"; text: string }
	| { kind: "done"; response: LlmResponse };

export interface LlmAdapter {
	readonly kind: ProviderKind;
	complete(request: LlmRequest): Promise<LlmResponse>;
	/**
	 * Optional streaming API. Adapters that don't implement this can be
	 * wrapped by a fallback that calls `complete` and emits the full text
	 * as a single delta (see `streamWithFallback` in this module).
	 */
	completeStream?(request: LlmRequest): AsyncIterable<LlmStreamEvent>;
}

/**
 * Wrap an adapter so callers can always iterate. For providers that
 * don't implement real streaming we just call `complete` and emit one
 * big delta — the caller code path stays identical.
 */
export async function* streamWithFallback(
	adapter: LlmAdapter,
	request: LlmRequest,
): AsyncIterable<LlmStreamEvent> {
	if (adapter.completeStream) {
		for await (const evt of adapter.completeStream(request)) yield evt;
		return;
	}
	const response = await adapter.complete(request);
	if (response.text) yield { kind: "delta", text: response.text };
	yield { kind: "done", response };
}

/** Conservative character-based estimate used when providers don't report usage. */
export function estimateTokens(text: string): number {
	// GPT family averages ~4 chars/token; 4.5 leaves a buffer for code.
	return Math.max(1, Math.ceil(text.length / 4.5));
}

/**
 * Matches exactly one model id: `base` itself, or `base` plus a dated snapshot suffix
 * (`-20261101`). Unlike a bare prefix test, `claude-fable-5-1` doesn't take `claude-fable-5-10`, and
 * `claude-haiku-5-5` doesn't take `claude-haiku-5-50`.
 */
export function modelIdMatcher(base: string): RegExp {
	return new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-\\d{8})?$`);
}
