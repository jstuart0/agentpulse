import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CLAUDE_TRANSCRIPT_MAX_LINE_CHARS,
	CLAUDE_TRANSCRIPT_MAX_MODELS,
	createClaudeTranscriptUsageAccumulator,
} from "./agent-usage-claude.js";

const SID = "3f76a76f-e943-483a-a782-3c77e9b8655a";
const fixture = readFileSync(
	join(import.meta.dir, "__fixtures__/claude-transcript-2.1.319/usage.jsonl"),
	"utf-8",
)
	.trim()
	.split("\n");

const line = (req: string, model: string, out: number, over: Record<string, unknown> = {}) =>
	JSON.stringify({
		type: "assistant",
		sessionId: SID,
		requestId: req,
		message: {
			model,
			usage: {
				input_tokens: 1,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
				output_tokens: out,
			},
		},
		...over,
	});

function feedAll(lines: string[], saved?: unknown) {
	const acc = createClaudeTranscriptUsageAccumulator(SID, saved);
	for (const l of lines) acc.feedLine(l);
	return acc;
}

describe("the Claude transcript accumulator", () => {
	test("the fixture's totals per model; the second model's row is exact", () => {
		const entries = feedAll(fixture).entries();
		expect(entries.length).toBe(2);
		const haiku = entries.find((e) => e.model === "claude-haiku-5-5");
		const opus = entries.find((e) => e.model === "claude-opus-5");
		expect(haiku).toEqual({
			model: "claude-haiku-5-5",
			runKey: "transcript",
			input: 10,
			cachedInput: 1200,
			cacheWrite5m: 1500,
			cacheWrite1h: 0,
			output: 100,
		});
		expect(opus).toEqual({
			model: "claude-opus-5",
			runKey: "transcript",
			input: 10,
			cachedInput: 0,
			cacheWrite5m: 2000,
			cacheWrite1h: 500,
			output: 90,
		});
		expect(JSON.stringify(entries)).not.toContain("AP_SENTINEL");
	});

	test("a request counts once, at the maximum of each counter", () => {
		const e = feedAll([line("r1", "m", 5), line("r1", "m", 50), line("r1", "m", 20)]).entries();
		expect(e[0]?.output).toBe(50);
	});

	test("a request id seen again after another request is ignored", () => {
		const e = feedAll([line("r1", "m", 5), line("r2", "m", 7), line("r1", "m", 99)]).entries();
		expect(e[0]?.output).toBe(12);
	});

	test("a line of another session is skipped and counted", () => {
		const acc = feedAll([line("r1", "m", 5), line("r2", "m", 9, { sessionId: "other" })]);
		expect(acc.entries()[0]?.output).toBe(5);
		expect(acc.skipped()).toBe(1);
	});

	test("a line over 256 KiB is skipped without parsing", () => {
		const acc = createClaudeTranscriptUsageAccumulator(SID);
		const result = acc.feedLine(`{"x":"${"a".repeat(CLAUDE_TRANSCRIPT_MAX_LINE_CHARS)}"}`);
		expect(result).toEqual({ kind: "skipped", why: "too_long" });
	});

	test("a bad counter drops the line; a ninth model is dropped", () => {
		expect(feedAll([line("r1", "m", -1 as number)]).entries()).toEqual([]);
		const many = Array.from({ length: CLAUDE_TRANSCRIPT_MAX_MODELS + 2 }, (_, i) =>
			line(`r${i}`, `model-${i}`, 1),
		);
		expect(feedAll(many).entries().length).toBe(CLAUDE_TRANSCRIPT_MAX_MODELS);
	});

	test("state round-trips and continues; corrupt state starts fresh", () => {
		const first = feedAll(fixture.slice(0, 4));
		const resumed = feedAll(fixture.slice(4), first.state());
		expect(resumed.entries()).toEqual(feedAll(fixture).entries());
		expect(feedAll([line("r1", "m", 3)], { v: 1, models: "nope" }).entries()[0]?.output).toBe(3);
		expect(feedAll([line("r1", "m", 3)], { v: 2 }).entries()[0]?.output).toBe(3);
	});

	test("the line's cwd comes back so the caller can judge it, and is not kept in the state", () => {
		const acc = createClaudeTranscriptUsageAccumulator(SID);
		expect(acc.feedLine(line("r1", "m", 1, { cwd: "/secret/dir" }))).toEqual({
			kind: "usage",
			cwd: "/secret/dir",
		});
		expect(JSON.stringify(acc.state())).not.toContain("/secret/dir");
	});
});
