import { describe, expect, test } from "bun:test";
import { estimateUsageCostMicroUsd, priceCompletion } from "./pricing.js";

const U = {
	inputTokens: 1_000_000,
	cacheReadTokens: 0,
	cacheWrite5mTokens: 0,
	cacheWrite1hTokens: 0,
	outputTokens: 0,
};

describe("estimateUsageCostMicroUsd", () => {
	test("unpriced for models with no exact, cited row", () => {
		for (const m of [
			"gpt-5.5",
			"claude-opus-4-1",
			"unknown",
			"claude-opus-4-6",
			"claude-sonnet-5-50",
		]) {
			expect(estimateUsageCostMicroUsd(m, U)).toBeNull();
		}
	});
	test("an exact row prices every counter class", () => {
		const r = estimateUsageCostMicroUsd("claude-sonnet-5", {
			inputTokens: 1_000_000,
			cacheReadTokens: 1_000_000,
			cacheWrite5mTokens: 1_000_000,
			cacheWrite1hTokens: 1_000_000,
			outputTokens: 1_000_000,
		});
		expect(r).toEqual({ microUsd: 18_700_000, lowerBound: false });
	});
	test("a long-prompt tier is a lower bound", () => {
		expect(estimateUsageCostMicroUsd("claude-haiku-5-5", U)?.lowerBound).toBe(true);
	});
	test("clamps to one million dollars per row", () => {
		const r = estimateUsageCostMicroUsd("claude-fable-5", { ...U, inputTokens: 1e15 });
		expect(r?.microUsd).toBe(1_000_000_000_000);
	});
});

describe("priceCompletion is unchanged", () => {
	const u = {
		inputTokens: 2_000_000,
		outputTokens: 500_000,
		cacheReadTokens: 1_000_000,
		cacheWriteTokens: 300_000,
		cacheWrite1hTokens: 100_000,
		estimated: false,
	};
	const anthropic: Record<string, number> = {
		"claude-sonnet-5-5": 1000,
		"claude-sonnet-5": 1010,
		"claude-fable-5-2": 3980,
		"claude-fable-5-1": 4975,
		"claude-fable-5": 5050,
		"claude-mythos-5-2": 3980,
		"claude-mythos-5-1": 4975,
		"claude-mythos-5": 5050,
		"claude-opus-5-5": 2000,
		"claude-opus-5": 2525,
		"claude-haiku-5-5": 253,
		"claude-opus-4-6": 2525,
		"claude-opus-4-1": 7575,
		"claude-sonnet-4-5": 1515,
		"claude-haiku-4-5": 505,
		"gpt-5.5": 820,
		unknown: 1515,
	};
	test.each(Object.entries(anthropic))("anthropic %s", (model, cents) => {
		expect(priceCompletion("anthropic", model, u)).toBe(cents);
	});
});
