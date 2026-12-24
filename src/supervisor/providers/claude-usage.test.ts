import { describe, expect, test } from "bun:test";
import { claudeUsageBody, usageEntriesFromResult } from "./claude-usage.js";

const result = (modelUsage: unknown, extra: Record<string, unknown> = {}) => ({
	type: "result",
	result: "AP_SENTINEL_PROMPT_7f3a the model's own words",
	total_cost_usd: 0.5,
	modelUsage,
	...extra,
});
const row = {
	inputTokens: 4,
	outputTokens: 157,
	cacheReadInputTokens: 12945,
	cacheCreationInputTokens: 1208,
	cacheCreationEphemeral5mInputTokens: 1208,
	cacheCreationEphemeral1hInputTokens: 0,
	thinkingTokens: 3,
	contextWindow: 1000000,
	costUSD: 0.00035,
	canonicalModel: "x",
};

describe("claude usage from a result frame", () => {
	test("maps the allowlisted integers and nothing else", () => {
		const body = claudeUsageBody("s1", result({ "claude-haiku-5-5": row }), "cumulative", "run-1");
		expect(body).toEqual({
			session_id: "s1",
			usage: {
				v: 1,
				agent: "claude_code",
				accounting: "anthropic",
				merge: "cumulative",
				models: [
					{
						model: "claude-haiku-5-5",
						runKey: "run-1",
						input: 4,
						output: 157,
						cachedInput: 12945,
						cacheWrite5m: 1208,
						cacheWrite1h: 0,
						reasoning: 3,
						contextWindow: 1000000,
					},
				],
			},
		});
		const text = JSON.stringify(body);
		expect(text).not.toContain("AP_SENTINEL");
		expect(text).not.toContain("costUSD");
		expect(text).not.toContain("0.5");
	});

	test("strips a context suffix from the model id", () => {
		expect(usageEntriesFromResult(result({ "claude-opus-5[1m]": row }), "k")[0]?.model).toBe(
			"claude-opus-5",
		);
	});

	test("a malformed entry is skipped; no usable entry gives null", () => {
		const bad = { ...row, inputTokens: -1 };
		expect(usageEntriesFromResult(result({ a: bad, b: "x", "bad model!": row }), "k")).toEqual([]);
		expect(claudeUsageBody("s", result({}), "additive", "k")).toBeNull();
		expect(claudeUsageBody("s", { type: "result" }, "additive", "k")).toBeNull();
		expect(claudeUsageBody("s", result([row]), "additive", "k")).toBeNull();
		expect(usageEntriesFromResult(result({ a: { ...row, inputTokens: 1.5 } }), "k")).toEqual([]);
	});

	test("at most 8 models", () => {
		const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`m${i}`, row]));
		expect(usageEntriesFromResult(result(many), "k").length).toBe(8);
	});

	test("an optional field of the wrong type is left off, not the entry", () => {
		const [e] = usageEntriesFromResult(result({ m: { ...row, cacheReadInputTokens: "9" } }), "k");
		expect(e?.cachedInput).toBeUndefined();
		expect(e?.input).toBe(4);
	});
});

describe("a real Claude Code 2.1.319 result frame", () => {
	test("int-bash-key.jsonl: the last result maps to its own integers, with no text or cost field", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const lines = readFileSync(
			join(import.meta.dir, "__fixtures__/claude-2.1.319/int-bash-key.jsonl"),
			"utf-8",
		)
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { dir: string; frame: Record<string, unknown> })
			.filter((l) => l.dir === "out" && l.frame.type === "result");
		expect(lines.length).toBe(2);
		const last = lines.at(-1)?.frame as Record<string, unknown>;
		const body = claudeUsageBody("s1", last, "additive", "act-1");
		const models = body?.usage.models ?? [];
		expect(models.length).toBe(1);
		expect(models[0]).toMatchObject({
			model: "claude-haiku-5-5",
			runKey: "act-1",
			input: 4,
			output: 99,
			cachedInput: 16154,
		});
		expect(JSON.stringify(body)).not.toContain("costUSD");
		expect(JSON.stringify(body)).not.toContain(String(last.result ?? "\u0000no-result"));
	});
});
