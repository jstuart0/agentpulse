import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createAnthropicAdapter } from "./anthropic.js";
import { createCohereAdapter } from "./cohere.js";
import { createOpenAICompatibleAdapter } from "./openai-compatible.js";
import { priceCompletion } from "./pricing.js";
import {
	type LlmAdapter,
	LlmError,
	type LlmResponse,
	estimateTokens,
	streamWithFallback,
} from "./types.js";

const originalFetch = globalThis.fetch;
let capturedRequests: Array<{ url: string; init: RequestInit }> = [];

function mockFetch(response: Response | (() => Response)) {
	globalThis.fetch = ((url: string, init?: RequestInit) => {
		capturedRequests.push({ url: String(url), init: init ?? {} });
		return Promise.resolve(typeof response === "function" ? response() : response);
	}) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
	capturedRequests = [];
});
afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("anthropic adapter", () => {
	test("sends x-api-key and cache_control system block", async () => {
		mockFetch(
			new Response(
				JSON.stringify({
					content: [{ type: "text", text: "hi" }],
					usage: { input_tokens: 10, output_tokens: 2 },
				}),
				{ status: 200 },
			),
		);
		const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test" });
		const res = await adapter.complete({
			systemPrompt: "You are a watcher",
			transcriptPrompt: "some events",
			model: "claude-sonnet-4-6",
		});
		expect(res.text).toBe("hi");
		expect(res.usage.inputTokens).toBe(10);
		expect(res.usage.estimated).toBe(false);
		const [req] = capturedRequests;
		expect((req.init.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant-test");
		const body = JSON.parse(String(req.init.body));
		expect(body.system[0].cache_control.type).toBe("ephemeral");
		expect(body.messages[0].content).toBe("some events");
	});

	function okResponse() {
		return new Response(
			JSON.stringify({
				content: [{ type: "text", text: "ok" }],
				usage: { input_tokens: 1, output_tokens: 1 },
			}),
			{ status: 200 },
		);
	}

	async function sentBody(
		model: string,
		extra: { temperature?: number; disableReasoning?: boolean } = {},
	) {
		capturedRequests = [];
		mockFetch(okResponse);
		const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test" });
		await adapter.complete({ systemPrompt: "s", transcriptPrompt: "t", model, ...extra });
		return JSON.parse(String(capturedRequests[0].init.body)) as Record<string, unknown>;
	}

	test("sends temperature to the models that still take it, plain and dated", async () => {
		for (const model of [
			"claude-sonnet-4-6",
			"claude-haiku-4-5",
			"claude-opus-4-1-20250805",
			"claude-sonnet-4-20250514",
			"claude-3-5-haiku-20241022",
		]) {
			expect((await sentBody(model)).temperature).toBe(0.2);
		}
		expect((await sentBody("claude-sonnet-4-6", { temperature: 0 })).temperature).toBe(0);
	});

	test("leaves temperature out for models that refuse it, and for names it doesn't know", async () => {
		for (const model of [
			"claude-haiku-5-5",
			"claude-sonnet-5-5",
			"claude-sonnet-5",
			"claude-opus-4-7",
			"claude-opus-4-8",
			"claude-opus-5-5",
			"claude-fable-5-2",
			"some-future-model",
		]) {
			const body = await sentBody(model, { temperature: 0.3 });
			expect(body).not.toHaveProperty("temperature");
		}
	});

	test("turns thinking off on Haiku 5.5 only when the caller asks for no reasoning", async () => {
		expect((await sentBody("claude-haiku-5-5", { disableReasoning: true })).thinking).toEqual({
			type: "disabled",
		});
		expect(await sentBody("claude-haiku-5-5")).not.toHaveProperty("thinking");
		expect(await sentBody("claude-sonnet-4-6", { disableReasoning: true })).not.toHaveProperty(
			"thinking",
		);
		expect(await sentBody("claude-opus-5-5", { disableReasoning: true })).not.toHaveProperty(
			"thinking",
		);
	});

	test("asks Sonnet 5.5 for no up-front thinking with between_tools, never disabled, only on request", async () => {
		const on = await sentBody("claude-sonnet-5-5", { disableReasoning: true });
		expect(on.thinking).toEqual({ type: "between_tools" });
		expect(on).not.toHaveProperty("output_config");
		const off = await sentBody("claude-sonnet-5-5");
		expect(off).not.toHaveProperty("thinking");
		expect(off).not.toHaveProperty("output_config");
		// a name that merely starts like it is not Sonnet 5.5
		expect(await sentBody("claude-sonnet-5-50", { disableReasoning: true })).not.toHaveProperty(
			"thinking",
		);
	});

	test("turns thinking off with disabled on Sonnet 5 and Opus 5, plain or dated, only on request", async () => {
		for (const model of ["claude-sonnet-5", "claude-opus-5", "claude-opus-5-20261001"]) {
			const on = await sentBody(model, { disableReasoning: true });
			expect(on.thinking).toEqual({ type: "disabled" });
			expect(on).not.toHaveProperty("output_config");
			expect(await sentBody(model)).not.toHaveProperty("thinking");
		}
	});

	test("reads the 1-hour share of cache writes from usage.cache_creation", async () => {
		const usageOf = async (usage: unknown) => {
			mockFetch(
				new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage }), {
					status: 200,
				}),
			);
			const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test" });
			return (
				await adapter.complete({
					systemPrompt: "s",
					transcriptPrompt: "t",
					model: "claude-opus-5-5",
				})
			).usage;
		};
		const split = await usageOf({
			input_tokens: 10,
			output_tokens: 1,
			cache_creation_input_tokens: 248,
			cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
		});
		expect(split.cacheWriteTokens).toBe(248);
		expect(split.cacheWrite1hTokens).toBe(100);
		// no split reported (older API shape), or a malformed one: no 1h share is claimed
		expect(
			(await usageOf({ input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 5 }))
				.cacheWrite1hTokens,
		).toBeUndefined();
		expect(
			(
				await usageOf({
					input_tokens: 1,
					output_tokens: 1,
					cache_creation_input_tokens: 5,
					cache_creation: { ephemeral_1h_input_tokens: "7" },
				})
			).cacheWrite1hTokens,
		).toBeUndefined();
	});

	test("asks Opus 5.5 for low effort, never thinking disabled, only on request", async () => {
		const on = await sentBody("claude-opus-5-5", { disableReasoning: true });
		expect(on.output_config).toEqual({ effort: "low" });
		expect(on).not.toHaveProperty("thinking");
		const off = await sentBody("claude-opus-5-5");
		expect(off).not.toHaveProperty("output_config");
		expect(off).not.toHaveProperty("thinking");
	});

	test("sends no assistant turn (a prefill is a 400 on the 5.x models)", async () => {
		for (const model of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
			const body = await sentBody(model, { disableReasoning: true });
			const roles = (body.messages as Array<{ role: string }>).map((m) => m.role);
			expect(roles).toEqual(["user"]);
		}
	});

	test("reads only the text blocks when a thinking block comes back", async () => {
		mockFetch(
			new Response(
				JSON.stringify({
					content: [
						{ type: "thinking", thinking: "" },
						{ type: "text", text: "answer" },
					],
					stop_reason: "end_turn",
					usage: { input_tokens: 3, output_tokens: 5 },
				}),
				{ status: 200 },
			),
		);
		const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test" });
		const res = await adapter.complete({
			systemPrompt: "s",
			transcriptPrompt: "t",
			model: "claude-haiku-5-5",
		});
		expect(res.text).toBe("answer");
	});

	test("normalizes 401 to permanent_auth", async () => {
		mockFetch(new Response("unauthorized", { status: 401 }));
		const adapter = createAnthropicAdapter({ apiKey: "bad" });
		const err = await adapter
			.complete({
				systemPrompt: "x",
				transcriptPrompt: "y",
				model: "claude-sonnet-4-6",
			})
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LlmError);
		const llm = err as LlmError;
		expect(llm.subType).toBe("permanent_auth");
		expect(llm.status).toBe(401);
	});

	test("normalizes 429 to transient_rate_limit", async () => {
		mockFetch(new Response("slow down", { status: 429 }));
		const adapter = createAnthropicAdapter({ apiKey: "ok" });
		const err = await adapter
			.complete({
				systemPrompt: "x",
				transcriptPrompt: "y",
				model: "claude-sonnet-4-6",
			})
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LlmError);
		expect((err as LlmError).subType).toBe("transient_rate_limit");
	});

	test("normalizes 500 to transient_timeout (retryable)", async () => {
		mockFetch(new Response("boom", { status: 503 }));
		const adapter = createAnthropicAdapter({ apiKey: "ok" });
		const err = await adapter
			.complete({
				systemPrompt: "x",
				transcriptPrompt: "y",
				model: "claude-sonnet-4-6",
			})
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LlmError);
		expect((err as LlmError).subType).toBe("transient_timeout");
	});

	test("estimates tokens when usage is missing", async () => {
		mockFetch(
			new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }] }), {
				status: 200,
			}),
		);
		const adapter = createAnthropicAdapter({ apiKey: "ok" });
		const res = await adapter.complete({
			systemPrompt: "sys",
			transcriptPrompt: "twelve chars", // ~3 tokens est
			model: "claude-sonnet-4-6",
		});
		expect(res.usage.estimated).toBe(true);
		expect(res.usage.inputTokens).toBeGreaterThan(0);
	});
});

describe("openai-compatible adapter", () => {
	test("posts standard chat completions shape", async () => {
		mockFetch(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "ok" } }],
					usage: { prompt_tokens: 5, completion_tokens: 1 },
				}),
				{ status: 200 },
			),
		);
		const adapter = createOpenAICompatibleAdapter({
			apiKey: "sk-test",
			baseUrl: "http://localhost:11434/v1",
		});
		const res = await adapter.complete({
			systemPrompt: "sys",
			transcriptPrompt: "body",
			model: "qwen2.5:7b",
		});
		expect(res.text).toBe("ok");
		const [req] = capturedRequests;
		expect(req.url).toBe("http://localhost:11434/v1/chat/completions");
		const body = JSON.parse(String(req.init.body));
		expect(body.messages[0].role).toBe("system");
		expect(body.messages[1].role).toBe("user");
		expect(body.model).toBe("qwen2.5:7b");
		expect((req.init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
	});

	test("uses fallback 'ollama' token when apiKey is empty", async () => {
		mockFetch(
			new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }),
		);
		const adapter = createOpenAICompatibleAdapter({
			apiKey: "",
			baseUrl: "http://localhost:11434/v1",
		});
		await adapter.complete({
			systemPrompt: "s",
			transcriptPrompt: "u",
			model: "llama3.1",
		});
		const [req] = capturedRequests;
		expect((req.init.headers as Record<string, string>).Authorization).toBe("Bearer ollama");
	});

	test("normalizes auth errors", async () => {
		mockFetch(new Response("no auth", { status: 403 }));
		const adapter = createOpenAICompatibleAdapter({
			apiKey: "",
			baseUrl: "https://api.example/v1",
		});
		const err = await adapter
			.complete({ systemPrompt: "s", transcriptPrompt: "u", model: "x" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LlmError);
		expect((err as LlmError).subType).toBe("permanent_auth");
	});
});

describe("token estimator", () => {
	test("is monotonic", () => {
		expect(estimateTokens("")).toBe(1);
		expect(estimateTokens("short")).toBeLessThan(estimateTokens("a much longer string of words"));
	});
});

describe("pricing", () => {
	test("free for openai_compatible regardless of model", () => {
		expect(
			priceCompletion("openai_compatible", "qwen2.5:7b", {
				inputTokens: 100_000,
				outputTokens: 10_000,
				estimated: false,
			}),
		).toBe(0);
	});

	test("charges anthropic sonnet correctly", () => {
		const cents = priceCompletion("anthropic", "claude-sonnet-4-6", {
			inputTokens: 1_000_000,
			outputTokens: 200_000,
			estimated: false,
		});
		// 1M * 300c/1M + 200k * 1500c/1M = 300 + 300 = 600c
		expect(cents).toBe(600);
	});

	test("anthropic: input_tokens already excludes cached tokens, so nothing is subtracted (P5-3)", () => {
		const cents = priceCompletion("anthropic", "claude-sonnet-4-6", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheReadTokens: 500_000,
			estimated: false,
		});
		// 1M * 300c/1M + cache read 500k * 30c/1M = 300 + 15 = 315c (was 165c: the old formula took 500k off input)
		expect(cents).toBe(315);
	});

	test("anthropic: cache creation tokens are billed at 1.25x the input rate (P5-3)", () => {
		const cents = priceCompletion("anthropic", "claude-sonnet-4-6", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheReadTokens: 500_000,
			cacheWriteTokens: 200_000,
			estimated: false,
		});
		// 300 + 200k * 1.25 * 300c/1M (= 75) + 500k * 30c/1M (= 15) = 390c
		expect(cents).toBe(390);
	});

	test("anthropic: the usage the adapter really maps from the provider's response prices as input + creation + read (P5-3)", async () => {
		mockFetch(
			new Response(
				JSON.stringify({
					content: [{ type: "text", text: "hi" }],
					usage: {
						input_tokens: 2_000,
						output_tokens: 1_000,
						cache_creation_input_tokens: 40_000,
						cache_read_input_tokens: 100_000,
					},
				}),
				{ status: 200 },
			),
		);
		const adapter = createAnthropicAdapter({ apiKey: "sk-ant-test" });
		const res = await adapter.complete({
			systemPrompt: "s",
			transcriptPrompt: "t",
			model: "claude-sonnet-4-6",
		});
		expect(res.usage).toMatchObject({
			inputTokens: 2_000,
			cacheReadTokens: 100_000,
			cacheWriteTokens: 40_000,
		});
		// 2k * 300/1M = 0.6; 40k * 1.25 * 300/1M = 15; 100k * 30/1M = 3; 1k * 1500/1M = 1.5 => 20.1 => 21c
		expect(priceCompletion("anthropic", "claude-sonnet-4-6", res.usage)).toBe(21);
	});

	test("openai-style usage (cached tokens included in prompt_tokens) keeps the subtraction (P5-3)", () => {
		const cents = priceCompletion("openai", "gpt-5", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheReadTokens: 500_000,
			estimated: false,
		});
		// billed input 500k * 125c/1M + cached 500k * 13c/1M = 62.5 + 6.5 = 69c
		expect(cents).toBe(69);
	});

	test("falls back to a default rate for unknown models", () => {
		const cents = priceCompletion("openai", "unknown-exotic-model", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// Decision 1: fallback raised to sonnet-class 300c/1500c.
		// 1M * 300c/1M + 1M * 1500c/1M = 300 + 1500 = 1800c
		expect(cents).toBe(1800);
	});

	test("fallback rate applies Decision 1's raised input rate", () => {
		const cents = priceCompletion("openai", "some-brand-new-unlisted-model", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(300);
	});

	test("fallback rate includes cache-read pricing for unmatched models", () => {
		const cents = priceCompletion("openai", "yet-another-unlisted-model", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheReadTokens: 500_000,
			estimated: false,
		});
		// billed input 500k * 300c/1M + cached 500k * 30c/1M = 150 + 15 = 165c
		expect(cents).toBe(165);
	});

	test("logs fallback pricing exactly once per unmatched model name", () => {
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			priceCompletion("openai", "log-once-model-a", {
				inputTokens: 1000,
				outputTokens: 0,
				estimated: false,
			});
			priceCompletion("openai", "log-once-model-a", {
				inputTokens: 1000,
				outputTokens: 0,
				estimated: false,
			});
			expect(warnSpy).toHaveBeenCalledTimes(1);

			priceCompletion("openai", "log-once-model-b", {
				inputTokens: 1000,
				outputTokens: 0,
				estimated: false,
			});
			expect(warnSpy).toHaveBeenCalledTimes(2);
		} finally {
			warnSpy.mockRestore();
		}
	});

	test("returns zero cost for zero tokens on a matched rate", () => {
		const cents = priceCompletion("anthropic", "claude-sonnet-4-6", {
			inputTokens: 0,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(0);
	});

	test("returns zero cost for zero tokens on the fallback rate", () => {
		const cents = priceCompletion("openai", "zero-token-unlisted-model", {
			inputTokens: 0,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(0);
	});

	test("clamps billed input at zero when cacheReadTokens exceeds inputTokens (openai-style usage)", () => {
		const cents = priceCompletion("openai", "unknown-clamp-model", {
			inputTokens: 100,
			outputTokens: 0,
			cacheReadTokens: 1_000_000,
			estimated: false,
		});
		// cache-only cost: 1_000_000 * 30c/1M = 30c. Malformed usage (more cache
		// reads reported than input tokens) must not discount below that floor.
		expect(cents).toBe(30);
	});

	// One row per model: a typo'd regex or a mis-ordered row falls through to a neighbour or to the
	// sonnet-class fallback (300c / 1500c / 30c), so each case uses 1M input + 1M output + 1M cache reads
	// and checks the sum against the page's list price, plus that no fallback warning fired.
	test.each([
		// model, input, output, cache read (cents per 1M)
		["claude-sonnet-5-5", 200, 1000, 10],
		["claude-sonnet-5", 200, 1000, 20],
		["claude-fable-5-2", 800, 4000, 20],
		["claude-fable-5-1", 1000, 5000, 25],
		["claude-fable-5", 1000, 5000, 100],
		["claude-mythos-5-2", 800, 4000, 20],
		["claude-mythos-5-1", 1000, 5000, 25],
		["claude-mythos-5", 1000, 5000, 100],
		["claude-opus-5-5", 400, 2000, 20],
		["claude-opus-5", 500, 2500, 50],
		["claude-opus-4-8", 500, 2500, 50],
		["claude-opus-4-5-20251101", 500, 2500, 50],
		["claude-opus-4-1", 1500, 7500, 150],
		["claude-opus-4-20250514", 1500, 7500, 150],
		["claude-sonnet-4-6", 300, 1500, 30],
	])(
		"charges %s at its list price, not a neighbour's or the fallback",
		(model, inC, outC, cacheC) => {
			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			try {
				const usage = { estimated: false } as const;
				expect(
					priceCompletion("anthropic", model, {
						...usage,
						inputTokens: 1_000_000,
						outputTokens: 0,
					}),
				).toBe(inC);
				expect(
					priceCompletion("anthropic", model, {
						...usage,
						inputTokens: 0,
						outputTokens: 1_000_000,
					}),
				).toBe(outC);
				expect(
					priceCompletion("anthropic", model, {
						...usage,
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 1_000_000,
					}),
				).toBe(cacheC);
				// 5m cache write is 1.25x input on every row
				expect(
					priceCompletion("anthropic", model, {
						...usage,
						inputTokens: 0,
						outputTokens: 0,
						cacheWriteTokens: 1_000_000,
					}),
				).toBe(Math.ceil(inC * 1.25));
				expect(warnSpy).not.toHaveBeenCalled();
			} finally {
				warnSpy.mockRestore();
			}
		},
	);

	test("an unlisted point release is not priced as its neighbour: it falls back and is logged", () => {
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			for (const model of [
				"claude-fable-5-10",
				"claude-haiku-5-50",
				"claude-opus-5-50",
				"claude-sonnet-5-55",
				"claude-mythos-5-20",
			]) {
				const cents = priceCompletion("anthropic", model, {
					inputTokens: 1_000_000,
					outputTokens: 0,
					estimated: false,
				});
				expect(cents).toBe(300); // FALLBACK_RATE input
			}
			expect(warnSpy).toHaveBeenCalledTimes(5);
		} finally {
			warnSpy.mockRestore();
		}
		// positive control: the dated form of a listed id still matches its own row
		expect(
			priceCompletion("anthropic", "claude-haiku-5-5-20261101", {
				inputTokens: 100_000,
				outputTokens: 0,
				estimated: false,
			}),
		).toBe(1); // 100k at 10c/1M (30c if it fell back)
	});

	test("bills 1-hour cache writes at 2x input and 5-minute ones at 1.25x", () => {
		const base = { inputTokens: 0, outputTokens: 0, estimated: false } as const;
		// claude-opus-5-5: $4 input = 400c per 1M. 1M 5m = 500c, 1M 1h = 800c.
		expect(
			priceCompletion("anthropic", "claude-opus-5-5", { ...base, cacheWriteTokens: 1_000_000 }),
		).toBe(500);
		expect(
			priceCompletion("anthropic", "claude-opus-5-5", {
				...base,
				cacheWriteTokens: 1_000_000,
				cacheWrite1hTokens: 1_000_000,
			}),
		).toBe(800);
		// mixed: 600k at 1.25x + 400k at 2x = 300 + 320 = 620c
		expect(
			priceCompletion("anthropic", "claude-opus-5-5", {
				...base,
				cacheWriteTokens: 1_000_000,
				cacheWrite1hTokens: 400_000,
			}),
		).toBe(620);
		// a split larger than the total, or negative, is clamped to it
		expect(
			priceCompletion("anthropic", "claude-opus-5-5", {
				...base,
				cacheWriteTokens: 1_000_000,
				cacheWrite1hTokens: 5_000_000,
			}),
		).toBe(800);
		expect(
			priceCompletion("anthropic", "claude-opus-5-5", {
				...base,
				cacheWriteTokens: 1_000_000,
				cacheWrite1hTokens: -3,
			}),
		).toBe(500);
	});

	test("a dated Fable 5 snapshot is not taken for Fable 5.2", () => {
		const cents = priceCompletion("anthropic", "claude-fable-5-20260801", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(1000); // Fable 5's $10, not Fable 5.2's $8
		expect(
			priceCompletion("anthropic", "claude-fable-5-2-20261101", {
				inputTokens: 1_000_000,
				outputTokens: 0,
				estimated: false,
			}),
		).toBe(800);
	});

	test("charges claude-haiku-5-5 at its own rate, not the fallback", () => {
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const cents = priceCompletion("anthropic", "claude-haiku-5-5", {
				inputTokens: 50_000,
				outputTokens: 1_000_000,
				cacheReadTokens: 40_000,
				estimated: false,
			});
			// 50k*10c/1M + 40k*1c/1M + 1M*50c/1M = 0.5 + 0.04 + 50 = 50.54 -> 51c
			expect(cents).toBe(51);
			expect(warnSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	test("charges claude-haiku-5-5 its long-prompt rate past 100K prompt tokens, cache included", () => {
		const atLimit = priceCompletion("anthropic", "claude-haiku-5-5", {
			inputTokens: 60_000,
			outputTokens: 0,
			cacheReadTokens: 40_000,
			estimated: false,
		});
		// exactly 100K: base rate, 60k*10c/1M + 40k*1c/1M = 0.64 -> 1c
		expect(atLimit).toBe(1);
		const over = priceCompletion("anthropic", "claude-haiku-5-5", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*50c/1M + 1M*250c/1M = 300c
		expect(over).toBe(300);
	});

	test("orders claude-haiku-4-5 before the haiku-4 prefix pattern", () => {
		const cents = priceCompletion("anthropic", "claude-haiku-4-5", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			estimated: false,
		});
		// haiku-4-5 rate (100c), not haiku-4's prefix-matched 80c
		expect(cents).toBe(100);
	});

	test("orders a dated claude-haiku-4-5 successor before the haiku-4 prefix pattern", () => {
		const cents = priceCompletion("anthropic", "claude-haiku-4-5-20260115", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(100);
	});

	test("still charges plain claude-haiku-4 at the unchanged haiku-4 rate", () => {
		const cents = priceCompletion("anthropic", "claude-haiku-4-1-20250101", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			estimated: false,
		});
		expect(cents).toBe(80);
	});

	test("charges gpt-5-nano at its own coded rate", () => {
		const cents = priceCompletion("openai", "gpt-5-nano", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*5c/1M + 1M*40c/1M = 5+40 = 45c
		expect(cents).toBe(45);
	});

	test("charges gpt-5-mini at its own coded rate, not the generic gpt-5 rate", () => {
		const cents = priceCompletion("openai", "gpt-5-mini", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*25c/1M + 1M*200c/1M = 25+200 = 225c
		expect(cents).toBe(225);
		expect(cents).not.toBe(1125); // the generic gpt-5 rate, if mini fell through
	});

	test("charges the generic gpt-5 rate for bare gpt-5", () => {
		const cents = priceCompletion("openai", "gpt-5", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*125c/1M + 1M*1000c/1M = 125+1000 = 1125c
		expect(cents).toBe(1125);
	});

	test("charges o4-mini at its own coded rate", () => {
		const cents = priceCompletion("openai", "o4-mini", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*110c/1M + 1M*440c/1M = 110+440 = 550c
		expect(cents).toBe(550);
	});

	test("charges o3-mini at its own coded rate, not the generic o3 rate", () => {
		const cents = priceCompletion("openai", "o3-mini", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		expect(cents).toBe(550);
		expect(cents).not.toBe(1000); // the generic o3 rate, if o3-mini fell through
	});

	test("charges the generic o3 rate for bare o3", () => {
		const cents = priceCompletion("openai", "o3", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			estimated: false,
		});
		// 1M*200c/1M + 1M*800c/1M = 200+800 = 1000c
		expect(cents).toBe(1000);
	});

	test("charges cohere command-r at flash-tier rates", () => {
		const cents = priceCompletion("cohere", "command-r-08-2024", {
			inputTokens: 1_000_000,
			outputTokens: 100_000,
			estimated: false,
		});
		// 1M * 15c + 100k * 60c/1M = 15 + 6 = 21c
		expect(cents).toBe(21);
	});

	test("charges cohere command-r-plus at premium-tier rates", () => {
		const cents = priceCompletion("cohere", "command-r-plus-08-2024", {
			inputTokens: 1_000_000,
			outputTokens: 100_000,
			estimated: false,
		});
		// 1M * 250c + 100k * 1000c/1M = 250 + 100 = 350c
		expect(cents).toBe(350);
	});
});

describe("cohere adapter", () => {
	test("sends preamble + message and Authorization header", async () => {
		mockFetch(
			new Response(
				JSON.stringify({
					text: "ack",
					meta: { tokens: { input_tokens: 12, output_tokens: 3 } },
				}),
				{ status: 200 },
			),
		);
		const adapter = createCohereAdapter({ apiKey: "co-key" });
		const res = await adapter.complete({
			systemPrompt: "Watcher",
			transcriptPrompt: "events",
			model: "command-r",
		});
		expect(res.text).toBe("ack");
		expect(res.usage.inputTokens).toBe(12);
		expect(res.usage.outputTokens).toBe(3);
		expect(res.usage.estimated).toBe(false);

		const [req] = capturedRequests;
		expect(req.url).toBe("https://api.cohere.com/v1/chat");
		expect((req.init.headers as Record<string, string>).Authorization).toBe("Bearer co-key");
		const body = JSON.parse(String(req.init.body));
		expect(body.model).toBe("command-r");
		expect(body.message).toBe("events");
		expect(body.preamble).toBe("Watcher");
		// Default sampling matches the watcher's policy.
		expect(body.temperature).toBe(0.2);
	});

	test("trims trailing slashes on baseUrl override", async () => {
		mockFetch(new Response(JSON.stringify({ text: "" }), { status: 200 }));
		const adapter = createCohereAdapter({
			apiKey: "co-key",
			baseUrl: "https://proxy.example.com//",
		});
		await adapter.complete({
			systemPrompt: "x",
			transcriptPrompt: "y",
			model: "command-r",
		});
		expect(capturedRequests[0].url).toBe("https://proxy.example.com/v1/chat");
	});

	test("normalizes 401 to permanent_auth and surfaces message field", async () => {
		mockFetch(new Response(JSON.stringify({ message: "invalid api token" }), { status: 401 }));
		const adapter = createCohereAdapter({ apiKey: "bad" });
		const err = await adapter
			.complete({ systemPrompt: "x", transcriptPrompt: "y", model: "command-r" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LlmError);
		const llm = err as LlmError;
		expect(llm.subType).toBe("permanent_auth");
		expect(llm.status).toBe(401);
		expect(llm.message).toContain("invalid api token");
	});

	test("normalizes 429 to transient_rate_limit", async () => {
		mockFetch(new Response(JSON.stringify({ message: "rate limit" }), { status: 429 }));
		const adapter = createCohereAdapter({ apiKey: "ok" });
		const err = await adapter
			.complete({ systemPrompt: "x", transcriptPrompt: "y", model: "command-r" })
			.catch((e: unknown) => e);
		expect((err as LlmError).subType).toBe("transient_rate_limit");
	});

	test("estimates tokens when meta.tokens is missing", async () => {
		mockFetch(new Response(JSON.stringify({ text: "hello" }), { status: 200 }));
		const adapter = createCohereAdapter({ apiKey: "ok" });
		const res = await adapter.complete({
			systemPrompt: "x",
			transcriptPrompt: "transcript body",
			model: "command-r",
		});
		expect(res.text).toBe("hello");
		expect(res.usage.estimated).toBe(true);
		expect(res.usage.inputTokens).toBeGreaterThan(0);
		expect(res.usage.outputTokens).toBeGreaterThan(0);
	});
});

describe("TC-2.7 the optional stopReason does not disturb other callers", () => {
	const withoutStopReason: LlmResponse = {
		text: "hi",
		usage: { inputTokens: 1, outputTokens: 1, estimated: false },
		rawResponse: null,
	};

	test("TC-2.7 streamWithFallback passes a response with or without stopReason through untouched", async () => {
		for (const response of [
			withoutStopReason,
			{ ...withoutStopReason, stopReason: "length" as const },
		]) {
			const adapter: LlmAdapter = { kind: "openai", complete: async () => response };
			const events = [];
			for await (const evt of streamWithFallback(adapter, {
				systemPrompt: "s",
				transcriptPrompt: "t",
				model: "m",
			})) {
				events.push(evt);
			}
			expect(events).toEqual([
				{ kind: "delta", text: "hi" },
				{ kind: "done", response },
			]);
		}
	});

	test("TC-2.7 a real adapter response keeps its text, usage and raw body next to the new field", async () => {
		const raw = {
			content: [{ type: "text", text: "hi" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 10, output_tokens: 2 },
		};
		mockFetch(new Response(JSON.stringify(raw), { status: 200 }));
		const res = await createAnthropicAdapter({ apiKey: "k" }).complete({
			systemPrompt: "s",
			transcriptPrompt: "t",
			model: "claude-sonnet-4-6",
		});
		expect(res).toMatchObject({
			text: "hi",
			stopReason: "end",
			usage: { inputTokens: 10, outputTokens: 2, estimated: false },
			rawResponse: raw,
		});
	});
});
