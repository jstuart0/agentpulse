import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const text = readFileSync(
	join(import.meta.dir, "__fixtures__/claude-transcript-2.1.319/usage.jsonl"),
	"utf-8",
);
const lines = text
	.trim()
	.split("\n")
	.map((l) => JSON.parse(l) as Record<string, any>);

describe("the Claude transcript usage fixture", () => {
	test("holds its declared shape", () => {
		const assistants = lines.filter((l) => l.type === "assistant");
		expect(new Set(assistants.map((l) => l.message.model)).size).toBeGreaterThanOrEqual(2);
		const byRequest = new Map<string, number>();
		for (const l of assistants) byRequest.set(l.requestId, (byRequest.get(l.requestId) ?? 0) + 1);
		expect([...byRequest.values()].some((n) => n > 1)).toBe(true);
		expect(new Set(lines.map((l) => l.sessionId)).size).toBe(1);
	});

	test("carries no text but the sentinel", () => {
		const strings: string[] = [];
		for (const l of lines) {
			const c = l.message?.content;
			if (typeof c === "string") strings.push(c);
			else if (Array.isArray(c)) for (const part of c) strings.push(part.text);
		}
		expect(strings.length).toBeGreaterThan(0);
		expect(strings.every((s) => s === "AP_SENTINEL_PROMPT_7f3a")).toBe(true);
	});
});
