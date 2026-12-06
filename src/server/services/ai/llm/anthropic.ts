import { llmFetch, readJsonCapped } from "../http.js";
import {
	type LlmAdapter,
	LlmError,
	type LlmRequest,
	type LlmResponse,
	classifyHttpError,
	estimateTokens,
	mapStopReason,
} from "./types.js";

const ANTHROPIC_STOP_REASONS = {
	end_turn: "end",
	stop_sequence: "end",
	max_tokens: "length",
	refusal: "refusal",
} as const;

/**
 * Models that still take a sampling temperature on the 2023-06-01 API version: Claude 3.x and the
 * Claude 4 releases up to 4.6, plain or as a dated snapshot. Newer models refuse it with a 400,
 * either any non-default value (Haiku 5.5, Sonnet 5.5) or the field itself (Opus 4.7 and later,
 * Sonnet 5, Fable), so for those, and for any name this doesn't recognise, it is left out.
 */
const TEMPERATURE_MODELS = /^claude-[23]|^claude-(?:opus|sonnet|haiku)-4(?:-[0-6])?(?:-\d{8})?$/;

/**
 * Haiku 5.x thinks by default and counts that toward max_tokens. It accepts `disabled` at its
 * default effort (medium), so a caller that asked for no reasoning gets none.
 */
const DISABLEABLE_THINKING_MODELS = /^claude-haiku-5/;

export function acceptsTemperature(model: string): boolean {
	return TEMPERATURE_MODELS.test(model);
}

interface AnthropicRequestParams {
	apiKey: string;
	baseUrl?: string;
	/** Default "2023-06-01" — unchanged since Messages API GA. */
	apiVersion?: string;
}

export function createAnthropicAdapter(params: AnthropicRequestParams): LlmAdapter {
	const apiKey = params.apiKey;
	const baseUrl = params.baseUrl?.replace(/\/+$/, "") || "https://api.anthropic.com";
	const apiVersion = params.apiVersion || "2023-06-01";

	return {
		kind: "anthropic",
		async complete(request: LlmRequest): Promise<LlmResponse> {
			const timeoutMs = request.timeoutMs ?? 60_000;
			const body = {
				model: request.model,
				max_tokens: request.maxTokens ?? 1024,
				...(acceptsTemperature(request.model) ? { temperature: request.temperature ?? 0.2 } : {}),
				...(request.disableReasoning && DISABLEABLE_THINKING_MODELS.test(request.model)
					? { thinking: { type: "disabled" } }
					: {}),
				system: [
					{
						type: "text",
						text: request.systemPrompt,
						// Prompt caching: the stable system prompt is cached, so
						// subsequent turns in the same session reuse it for free.
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [
					{
						role: "user",
						content: request.transcriptPrompt,
					},
				],
			};

			const response = await llmFetch(
				`${baseUrl}/v1/messages`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-api-key": apiKey,
						"anthropic-version": apiVersion,
					},
					body: JSON.stringify(body),
				},
				{ timeoutMs, signal: request.signal, label: "Anthropic" },
			);

			if (!response.ok) {
				const { subType, body: errBody, status } = await classifyHttpError(response);
				throw new LlmError(subType, `Anthropic ${status}: ${errBody.slice(0, 300)}`, status);
			}

			const json = (await readJsonCapped(response)) as {
				content?: Array<{ type: string; text?: string }>;
				stop_reason?: string | null;
				usage?: {
					input_tokens?: number;
					output_tokens?: number;
					cache_creation_input_tokens?: number;
					cache_read_input_tokens?: number;
				};
			};

			const text = (json.content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("");

			const usage = json.usage ?? {};
			return {
				text,
				stopReason: mapStopReason(json.stop_reason, ANTHROPIC_STOP_REASONS),
				usage: {
					inputTokens: usage.input_tokens ?? estimateTokens(request.transcriptPrompt),
					outputTokens: usage.output_tokens ?? estimateTokens(text),
					cacheReadTokens: usage.cache_read_input_tokens,
					cacheWriteTokens: usage.cache_creation_input_tokens,
					estimated: usage.input_tokens === undefined,
				},
				rawResponse: json,
			};
		},
	};
}
