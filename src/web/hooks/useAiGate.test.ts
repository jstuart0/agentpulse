import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { retryAiGate } from "./useAiGate.js";

describe("retryAiGate", () => {
	test("re-reads both the page's data and the AI status", async () => {
		const calls: string[] = [];
		await retryAiGate(
			async () => void calls.push("status"),
			() => void calls.push("page"),
		);
		expect(calls.sort()).toEqual(["page", "status"]);
	});

	test("a failed status read doesn't throw and doesn't stop the page's read", async () => {
		let reloaded = false;
		await retryAiGate(
			async () => {
				throw new Error("down");
			},
			() => {
				reloaded = true;
			},
		);
		expect(reloaded).toBe(true);
	});
});

describe("the gate never reads an error body", () => {
	test("the gate modules don't mention error codes or messages", () => {
		for (const rel of ["../lib/ai-gate.ts", "./useAiGate.ts", "../components/AiGatedPage.tsx"]) {
			const text = readFileSync(join(import.meta.dir, rel), "utf8");
			expect({ rel, found: /\.code\b|\.message\b|isAiDisabledError|err\.body/.test(text) }).toEqual(
				{
					rel,
					found: false,
				},
			);
		}
	});
});
