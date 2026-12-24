import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createCodexUsageAccumulator,
	normalizeCodexRateLimits,
	parseUsageReport,
	sameRateWindows,
} from "./agent-usage";

const NOW = Date.parse("2026-12-23T10:10:00Z");
const clean = (v: string) => /^[A-Za-z0-9_.:/@+-]{1,128}$/.test(v);
const entry = (over: Record<string, unknown> = {}) => ({
	model: "gpt-5.5",
	runKey: "thread",
	input: 100,
	output: 10,
	...over,
});
const report = (over: Record<string, unknown> = {}, models: unknown[] = [entry()]) => ({
	v: 1,
	agent: "codex_cli",
	accounting: "openai",
	merge: "cumulative",
	models,
	...over,
});
const parse = (v: unknown) => parseUsageReport(v, NOW, clean);

describe("parseUsageReport: envelope", () => {
	test.each([
		["v", { v: 2 }],
		["agent", { agent: "other" }],
		["accounting", { accounting: "x" }],
		["merge", { merge: "x" }],
		["unknown key", { extra: 1 }],
	])("refuses a bad %s", (_n, over) => {
		expect("refused" in parse(report(over))).toBe(true);
	});
	test("refuses 9 entries and accepts 8", () => {
		const many = (n: number) =>
			report(
				{},
				Array.from({ length: n }, (_, i) => entry({ runKey: `r${i}` })),
			);
		expect("refused" in parse(many(9))).toBe(true);
		expect("report" in parse(many(8))).toBe(true);
	});
});

describe("parseUsageReport: entries", () => {
	test("a bad entry is dropped and counted, not fatal", () => {
		const r = parse(
			report({}, [
				entry(),
				entry({ model: "bad model!" }),
				entry({ model: "sk-ant-secret", runKey: "x y" }),
				entry({ runKey: "t2", input: 1e12 }),
				entry({ runKey: "t3", extra: 1 }),
				entry({ runKey: "t4", input: 5, cachedInput: 6 }),
				entry(),
			]),
		);
		if (!("report" in r)) throw new Error("refused");
		expect(r.report.entries.length).toBe(1);
		expect(r.entryRefusals).toBe(6);
	});
	test("OpenAI normalization: cached == input gives 0 uncached, input + 1 is refused", () => {
		const ok = parse(report({}, [entry({ input: 50, cachedInput: 50 })]));
		if (!("report" in ok)) throw new Error("refused");
		expect(ok.report.entries[0]?.inputTokens).toBe(0);
		expect(ok.report.entries[0]?.cacheReadTokens).toBe(50);
		const bad = parse(report({}, [entry({ input: 50, cachedInput: 51 })]));
		if (!("report" in bad)) throw new Error("refused");
		expect(bad.report.entries.length).toBe(0);
	});
	test("anthropic accounting keeps input and cache reads separate", () => {
		const r = parse(
			report({ accounting: "anthropic", agent: "claude_code" }, [
				entry({ input: 5, cachedInput: 500, cacheWrite5m: 7 }),
			]),
		);
		if (!("report" in r)) throw new Error("refused");
		expect(r.report.entries[0]).toMatchObject({
			inputTokens: 5,
			cacheReadTokens: 500,
			cacheWrite5mTokens: 7,
		});
	});
	test("optional counters: absent and null mean not reported, 0 is 0", () => {
		const r = parse(
			report({}, [
				entry({ reasoning: null, contextTokens: 0 }),
				entry({ runKey: "b", reasoning: 0 }),
			]),
		);
		if (!("report" in r)) throw new Error("refused");
		expect(r.report.entries[0]).toMatchObject({
			reasoningTokens: 0,
			contextTokens: 0,
			contextWindow: null,
		});
	});
	test("a bracket suffix is stripped from the model", () => {
		const r = parse(report({}, [entry({ model: "claude-opus-4-6[1m]" })]));
		if (!("report" in r)) throw new Error("refused");
		expect(r.report.entries[0]?.model).toBe("claude-opus-4-6");
	});
	test("observedAt outside [now - 25 h, now + 5 min] is dropped", () => {
		const at = (ms: number) => {
			const r = parse(report({ observedAt: new Date(ms).toISOString() }));
			if (!("report" in r)) throw new Error("refused");
			return r.report.observedAt;
		};
		expect(at(NOW - 60_000)).not.toBeNull();
		expect(at(NOW - 26 * 3600_000)).toBeNull();
		expect(at(NOW + 10 * 60_000)).toBeNull();
	});
});

const synthetic = readFileSync(
	join(import.meta.dir, "../supervisor/services/__fixtures__/codex-usage/rollout-synthetic.jsonl"),
	"utf8",
)
	.split("\n")
	.filter(Boolean)
	.map((l) => JSON.parse(l));

function feedAll(acc = createCodexUsageAccumulator(), lines = synthetic) {
	for (const l of lines) acc.feed(l, NOW);
	return acc;
}

describe("Codex accumulator", () => {
	test("model switch attributes deltas, a decrease rebaselines, info:null is ignored", () => {
		const acc = feedAll();
		const byModel = Object.fromEntries(acc.entries().map((e) => [e.model, e]));
		expect(byModel["gpt-5.5"]).toMatchObject({
			input: 1000,
			cachedInput: 400,
			output: 200,
			reasoning: 50,
		});
		expect(byModel["gpt-5.5-codex"]).toMatchObject({
			input: 2400,
			cachedInput: 1300,
			output: 600,
			reasoning: 120,
		});
		expect(acc.rebaselines()).toBe(1);
	});
	test("the prompt sentinel never appears in an emitted entry or state", () => {
		const acc = feedAll();
		expect(JSON.stringify([acc.entries(), acc.state(), acc.rateLimits()])).not.toContain(
			"SENTINEL",
		);
	});
	test("reset at session_meta", () => {
		const acc = feedAll();
		acc.feed({ type: "session_meta", payload: { id: "x", model: "gpt-5.5" } }, NOW);
		expect(acc.entries()).toEqual([]);
	});
	test("a resumed fragment's first counter is the whole total, credited to the session model", () => {
		const acc = createCodexUsageAccumulator();
		acc.feed({ type: "session_meta", payload: { model: "gpt-5.5" } }, NOW);
		const frag = synthetic.filter((l) => l.payload?.info?.total_token_usage?.input_tokens === 3000);
		for (const l of frag) acc.feed(l, NOW);
		expect(acc.entries()[0]).toMatchObject({ model: "gpt-5.5", input: 3000 });
	});
	test("state round-trips and corrupt state is dropped", () => {
		const acc = feedAll();
		const again = createCodexUsageAccumulator(acc.state());
		expect(again.entries()).toEqual(acc.entries());
		const corrupt = createCodexUsageAccumulator({ v: 1, perModel: { "bad model": {} } });
		expect(corrupt.entries()).toEqual([]);
		expect(createCodexUsageAccumulator("garbage").entries()).toEqual([]);
	});
	test("bounded to 8 models", () => {
		const acc = createCodexUsageAccumulator();
		acc.feed({ type: "session_meta", payload: { model: "m0" } }, NOW);
		for (let i = 0; i < 10; i++) {
			acc.feed({ type: "turn_context", payload: { model: `m${i}` } }, NOW);
			acc.feed(
				{
					type: "event_msg",
					payload: {
						type: "token_count",
						info: { total_token_usage: { input_tokens: (i + 1) * 10, output_tokens: i + 1 } },
					},
				},
				NOW,
			);
		}
		expect(acc.entries().length).toBe(8);
		expect(acc.modelsDropped()).toBe(2);
	});
});

describe("rate limits", () => {
	const at = NOW;
	test("both resets forms, preferred windows first, percent clamped to one decimal", () => {
		const rl = normalizeCodexRateLimits(
			{
				primary: { used_percent: 130.46, window_minutes: 10080, resets_in_seconds: 3600 },
				secondary: {
					used_percent: 12.34,
					window_minutes: 300,
					resets_at: Math.floor(at / 1000) + 600,
				},
			},
			NOW,
			at,
		);
		expect(rl?.windows.map((w) => w.windowMinutes)).toEqual([300, 10080]);
		expect(rl?.windows[0]?.usedPercent).toBe(12.3);
		expect(rl?.windows[1]?.usedPercent).toBe(100);
		expect(rl?.windows[1]?.resetsAt).toBe(new Date(at + 3600_000).toISOString());
	});
	test("out-of-window reset is nulled; windowMinutes 0 and 50401 drop, 50400 is kept; two windows at most", () => {
		const w = (m: number, extra = {}) => ({ used_percent: 1, window_minutes: m, ...extra });
		const rl = normalizeCodexRateLimits(
			{ primary: w(300, { resets_at: 1 }), secondary: w(0) },
			NOW,
			at,
		);
		expect(rl?.windows).toEqual([{ windowMinutes: 300, usedPercent: 1, resetsAt: null }]);
		expect(normalizeCodexRateLimits({ primary: w(50401) }, NOW, at)).toBeNull();
		expect(normalizeCodexRateLimits({ primary: w(50400) }, NOW, at)?.windows.length).toBe(1);
		expect(
			normalizeCodexRateLimits({ primary: w(300), secondary: w(10080), tertiary: w(60) }, NOW, at)
				?.windows.length,
		).toBe(2);
	});
	test("a stale observation publishes nothing, and sameRateWindows ignores observedAt", () => {
		const rl = { primary: { used_percent: 1, window_minutes: 300 } };
		expect(normalizeCodexRateLimits(rl, NOW, NOW - 8 * 86_400_000)).toBeNull();
		const a = normalizeCodexRateLimits(rl, NOW, NOW);
		const b = normalizeCodexRateLimits(rl, NOW, NOW - 1000);
		expect(a?.observedAt).not.toBe(b?.observedAt);
		expect(sameRateWindows(a, b)).toBe(true);
	});
	test("the accumulator keeps the newest windows", () => {
		expect(feedAll().rateLimits()?.windows[0]?.usedPercent).toBe(20);
	});
});
