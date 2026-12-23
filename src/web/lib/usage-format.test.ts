import { describe, expect, test } from "bun:test";
import { formatCost, formatTokens, usageChipText } from "./usage-format.js";

describe("usage words", () => {
	test("tokens", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1_234_567)).toBe("1.2M");
		expect(formatTokens(15_000)).toBe("15k");
	});
	test("cost: exact, lower bound, unpriced", () => {
		expect(formatCost(0.84, false)).toBe("~$0.84");
		expect(formatCost(0.84, true)).toBe("≥ $0.84");
		expect(formatCost(null, false)).toBeNull();
		expect(formatCost(0.001, false)).toBe("~<$0.01");
	});
	test("chip", () => {
		expect(usageChipText({ totalTokens: 1_200_000, estCostUsd: 0.84, costLowerBound: false })).toBe(
			"1.2M tokens · ~$0.84",
		);
		expect(usageChipText({ totalTokens: 50, estCostUsd: null, costLowerBound: false })).toBe(
			"50 tokens · unpriced",
		);
	});
});
