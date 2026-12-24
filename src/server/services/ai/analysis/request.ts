/**
 * The analysis model call's request shape (AGEN-165, D14): one place builds it, the first call and the
 * repair alike, so a repair carries `disableReasoning` and the same limits. The time limit is read at
 * every call (`summaryCallTimeoutSeconds()`), never cached.
 */
import type { LlmRequest } from "../llm/types.js";
import {
	SUMMARY_CALL_OPTIONS,
	summaryCallTimeoutSeconds,
} from "../session-summary/prompt-limits.js";
import { type RepairKind, repairTrailer } from "./output-schema.js";
import type { BuiltAnalysisPrompt } from "./prompt.js";

export const ANALYSIS_CALL_OPTIONS = {
	disableReasoning: true,
	temperature: 0.2,
	maxTokens: SUMMARY_CALL_OPTIONS.maxTokens,
} as const;

export function buildAnalysisLlmRequest(
	built: BuiltAnalysisPrompt,
	model: string,
	options: { repair?: RepairKind; signal?: AbortSignal; timeoutMs?: number } = {},
): LlmRequest {
	return {
		systemPrompt: built.systemPrompt,
		transcriptPrompt: options.repair
			? `${built.transcriptPrompt}\n\n${repairTrailer(options.repair)}`
			: built.transcriptPrompt,
		model,
		...ANALYSIS_CALL_OPTIONS,
		timeoutMs: options.timeoutMs ?? summaryCallTimeoutSeconds() * 1000,
		...(options.signal ? { signal: options.signal } : {}),
	};
}
