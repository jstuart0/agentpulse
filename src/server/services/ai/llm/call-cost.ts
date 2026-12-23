import { priceCompletion } from "./pricing.js";
import { type ProviderKind, estimateTokens } from "./types.js";

/**
 * The most tokens a prompt can be, whatever its characters: the larger of the 4.5-characters-per-token
 * estimate and one token per two UTF-8 bytes (dense text, CJK and emoji run at 1 to 2 bytes per token,
 * where the estimate counts characters). Used wherever the budget must not be under-counted.
 */
export function worstCaseInputTokens(text: string): number {
	return Math.max(estimateTokens(text), Math.ceil(Buffer.byteLength(text, "utf8") / 2));
}

/** The most one model call can cost with these bounds, in cents. Zero for a free provider. */
export function maxCallCostCents(
	provider: { kind: ProviderKind; model: string },
	bounds: { inputTokens: number; outputTokens: number },
): number {
	return priceCompletion(provider.kind, provider.model, {
		inputTokens: bounds.inputTokens,
		outputTokens: bounds.outputTokens,
		estimated: true,
	});
}
