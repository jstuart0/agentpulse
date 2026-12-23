/**
 * Each adapter, over HTTP to a stub provider, takes the analysis request shape (the first call and the repair)
 * and returns text the analysis parser accepts; the reasoning-off hint is what each adapter documents.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "../__test_db.js";
import { startLlmStubServer } from "../../../test-utils/llm-stub-server.js";
import { getAdapter } from "../llm/registry.js";
import type { ProviderKind } from "../llm/types.js";
import { parseAnalysisAnswer } from "./output-schema.js";
import { buildAnalysisLlmRequest } from "./request.js";

const stub = startLlmStubServer();
afterAll(async () => {
	await stub.stop();
});
beforeAll(() => stub.reset());

const built = {
	systemPrompt: "system",
	transcriptPrompt: "user",
	nonces: ["n1", "n2"],
	redactionHits: 0,
};
const ANSWER = JSON.stringify({
	overview: "o",
	accomplishments: [],
	validations: [],
	unfinished: [],
	decisions: [],
});

const CASES: Array<{ kind: ProviderKind; shape: "openai" | "anthropic"; reasoningNone: boolean }> =
	[
		{ kind: "anthropic", shape: "anthropic", reasoningNone: false },
		{ kind: "openai", shape: "openai", reasoningNone: false },
		{ kind: "openai_compatible", shape: "openai", reasoningNone: true },
		{ kind: "openrouter", shape: "openai", reasoningNone: true },
		{ kind: "google", shape: "openai", reasoningNone: false },
	];

describe("analysis request shape", () => {
	for (const c of CASES) {
		test(`analysis request shape: ${c.kind}`, async () => {
			stub.reset();
			stub.script(
				c.shape,
				{
					text: ANSWER,
					stop: c.shape === "anthropic" ? "end_turn" : "stop",
					usage: { input: 10, output: 5 },
				},
				{
					text: ANSWER,
					stop: c.shape === "anthropic" ? "end_turn" : "stop",
					usage: { input: 10, output: 5 },
				},
			);
			const adapter = getAdapter({ kind: c.kind, apiKey: "k", baseUrl: stub.baseUrl(c.shape) });
			for (const repair of [undefined, { kind: "truncated" as const }]) {
				const request = buildAnalysisLlmRequest(built, "m", repair ? { repair } : {});
				expect(request.disableReasoning).toBe(true);
				const response = await adapter.complete(request);
				expect(parseAnalysisAnswer(response.text, "n1").ok).toBe(true);
			}
			const sent = stub.requests(c.shape).map((r) => JSON.parse(r.body) as Record<string, unknown>);
			expect(sent).toHaveLength(2);
			for (const body of sent) {
				expect("reasoning_effort" in body && body.reasoning_effort === "none").toBe(
					c.reasoningNone,
				);
			}
			expect(JSON.stringify(sent[1])).toContain("RESPONSE TRUNCATED");
		});
	}
});
