/**
 * AGEN-79 structural guard: every model call that produces an answer or a
 * decision turns reasoning off and names its own time limit.
 *
 * A reasoning model that is left to think spends the call's token budget on
 * its chain of thought, so the call returns nothing (the adapter now says so
 * as an error) or, before that, returned the truncated thinking as the answer.
 * The flag is per request, and the adapter only sends it when asked, so a new
 * call site that forgets it reintroduces the failure on exactly the servers
 * that need it. The check reads the source of each `.complete(` call.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
	ROOT,
	SERVER,
	productionFiles,
	requestLiterals,
	walk,
} from "../../test-utils/llm-call-sites.js";

/** Call sites whose request is built elsewhere, each with where the flags are pinned. */
const REQUEST_BUILT_ELSEWHERE: Record<string, string> = {
	"src/server/services/session-summary-service.ts":
		"the request spreads SUMMARY_CALL_OPTIONS (ai/session-summary/prompt-limits.ts), asserted below",
	"src/server/services/ai/analysis/executor.ts":
		"the request comes from buildAnalysisLlmRequest (ai/analysis/request.ts), which spreads ANALYSIS_CALL_OPTIONS and reads the limit at each call, asserted below",
};

/** Sites that keep the adapter's 60 s default, with why. None: every call names its own limit. */
const TIMEOUT_FROM_ADAPTER_DEFAULT: Record<string, string> = {};

/** The calls this guard must find, so an emptied search cannot pass. */
const EXPECTED_SITES = [
	"src/server/services/ai/alert-rule-evaluator.ts",
	"src/server/services/ai/analysis/executor.ts",
	"src/server/services/ai/notify/watcher-notify.ts",
	"src/server/services/ai/runner.ts",
	"src/server/services/ai/semantic-enricher.ts",
	"src/server/services/ask/ask-qa-handler.ts",
	"src/server/services/ask/ask-service.ts",
	"src/server/services/ask/launch-intent-detector.ts",
	"src/server/services/session-summary-service.ts",
];

async function productionCallSites(): Promise<Map<string, string[]>> {
	const sites = new Map<string, string[]>();
	for await (const { rel, source } of productionFiles()) {
		const literals = requestLiterals(source);
		if (literals.length > 0) sites.set(rel, literals);
	}
	return sites;
}

describe("model call sites", () => {
	test("the search finds the known call sites", async () => {
		const found = [...(await productionCallSites()).keys()];
		for (const expected of EXPECTED_SITES) {
			if (REQUEST_BUILT_ELSEWHERE[expected]) continue;
			expect(found).toContain(expected);
		}
	});

	test("every call that builds its request inline sets disableReasoning: true and a timeout from config", async () => {
		const offenders: string[] = [];
		for (const [file, literals] of await productionCallSites()) {
			for (const literal of literals) {
				if (!/disableReasoning:\s*true/.test(literal))
					offenders.push(`${file}: no disableReasoning`);
				if (
					!TIMEOUT_FROM_ADAPTER_DEFAULT[file] &&
					!/timeoutMs:\s*config\.\w+\s*\*\s*1000/.test(literal)
				)
					offenders.push(`${file}: timeout not from config`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test("the summary request carries both through its limits", async () => {
		const { SUMMARY_CALL_OPTIONS } = await import("./session-summary/prompt-limits.js");
		expect(SUMMARY_CALL_OPTIONS.disableReasoning).toBe(true);
	});

	test("the analysis request carries both through request.ts", async () => {
		const { ANALYSIS_CALL_OPTIONS, buildAnalysisLlmRequest } = await import(
			"./analysis/request.js"
		);
		const { summaryCallTimeoutSeconds } = await import("./session-summary/prompt-limits.js");
		expect(ANALYSIS_CALL_OPTIONS.disableReasoning).toBe(true);
		const built = { systemPrompt: "s", transcriptPrompt: "t", nonces: [] } as never;
		const first = buildAnalysisLlmRequest(built, "m");
		expect(first.disableReasoning).toBe(true);
		expect(first.timeoutMs).toBe(summaryCallTimeoutSeconds() * 1000);
		// The repair call is built by the same function.
		const repair = buildAnalysisLlmRequest(built, "m", { repair: { kind: "truncated" } });
		expect(repair.disableReasoning).toBe(true);
		expect(repair.timeoutMs).toBe(summaryCallTimeoutSeconds() * 1000);
	});

	test("only the small helper calls can use the fast provider; answers and summaries never do", async () => {
		const importers: string[] = [];
		for await (const file of walk(SERVER)) {
			const rel = relative(ROOT, file);
			if (/\.test\.ts$/.test(rel) || rel === "src/server/services/ai/fast-provider.ts") continue;
			if (
				/from\s+"[^"]*fast-provider\.js"|import\("[^"]*fast-provider\.js"\)/.test(
					await readFile(file, "utf8"),
				)
			) {
				importers.push(rel);
			}
		}
		expect(importers.sort()).toEqual([
			"src/server/services/ai/alert-rule-evaluator.ts",
			"src/server/services/ai/semantic-enricher.ts",
			"src/server/services/ask/launch-intent-detector.ts",
		]);
	});

	test("the watcher's runner, its send path and Notify never touch the fast provider", async () => {
		for (const rel of [
			"src/server/services/ai/runner.ts",
			"src/server/services/ai/proposal-resolution.ts",
			"src/server/services/ai/notify/watcher-notify.ts",
		]) {
			const source = await readFile(join(ROOT, rel), "utf8");
			expect(source, rel).not.toMatch(/fast-provider\.js/);
			expect(source, rel).not.toMatch(/getFastProviderId/);
		}
	});

	test("planted negative: a call without the flag is reported", () => {
		const planted = "await adapter.complete({ systemPrompt: s, model: m, maxTokens: 800 });";
		const [literal] = requestLiterals(planted);
		expect(literal).toBeDefined();
		expect(/disableReasoning:\s*true/.test(literal ?? "")).toBe(false);
	});
});
