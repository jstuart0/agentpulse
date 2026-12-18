import { createOpenAICompatibleAdapter } from "./openai-compatible.js";
import type { LlmAdapter } from "./types.js";

export const MISTRAL_BASE_URL = "https://api.mistral.ai/v1";

export function createMistralAdapter(params: { apiKey: string; baseUrl?: string }): LlmAdapter {
	return createOpenAICompatibleAdapter({
		kind: "mistral",
		apiKey: params.apiKey,
		baseUrl: params.baseUrl?.trim() || MISTRAL_BASE_URL,
	});
}
