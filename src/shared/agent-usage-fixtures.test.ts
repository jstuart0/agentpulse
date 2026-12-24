import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "../supervisor/services/__fixtures__");

function lines(path: string): Array<Record<string, any>> {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l));
}

const isTotal = (e: Record<string, any>) => e.payload?.info?.total_token_usage !== undefined;

describe("usage fixtures", () => {
	const synthetic = lines(join(FIXTURES, "codex-usage/rollout-synthetic.jsonl"));

	test("the synthetic rollout holds the line types it claims", () => {
		const types = new Set(synthetic.map((l) => l.type));
		for (const t of ["session_meta", "turn_context", "event_msg", "response_item"]) {
			expect(types.has(t)).toBe(true);
		}
		const models = new Set(
			synthetic.filter((l) => l.type === "turn_context").map((l) => l.payload.model),
		);
		expect(models.size).toBe(2);
		const counts = synthetic.filter((l) => l.payload?.type === "token_count");
		// Population floor: at least four token_count lines carry totals.
		expect(counts.filter(isTotal).length).toBeGreaterThanOrEqual(4);
		expect(counts.some((l) => l.payload.info === null)).toBe(true);
		const forms = JSON.stringify(counts.map((l) => l.payload.rate_limits));
		expect(forms).toContain("resets_at");
		expect(forms).toContain("resets_in_seconds");
		expect(readFileSync(join(FIXTURES, "codex-usage/rollout-synthetic.jsonl"), "utf8")).toContain(
			"AP_SENTINEL_PROMPT_7f3a",
		);
	});

	test("the named decreasing token_count is there", () => {
		const totals = synthetic
			.filter(isTotal)
			.map((l) => l.payload.info.total_token_usage.input_tokens);
		const decreasing = totals.filter((v, i) => i > 0 && v < (totals[i - 1] as number));
		expect(decreasing).toEqual([500]);
	});

	test("the 0.145 flattened token_count is the unrecognised shape", () => {
		const flat = lines(join(FIXTURES, "codex-rollout-0.145/rollout-sanitized.jsonl")).filter(
			(l) => l.type === "token_count",
		);
		expect(flat.length).toBeGreaterThanOrEqual(1);
		for (const l of flat) {
			expect(isTotal(l)).toBe(false);
			expect(l.payload.input_tokens).toBeDefined();
		}
	});
});
