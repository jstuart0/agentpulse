/** The usage views' wording and keys (AGEN-164): the window label, the unowned-sessions note, and per-epoch row keys. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), "utf8");

describe("usage views", () => {
	test("the overview says which sessions it counts and that unowned ones count for every member", () => {
		const text = read("UsageOverview.tsx");
		expect(text).toContain("Sessions active in the last 30 days (lifetime totals)");
		expect(text).toMatch(/title="Sessions nobody owns count for every member/);
	});
	test("a per-session row key includes more than model and source, so two epochs of one model don't collide", () => {
		const text = read("session-detail/SessionUsagePanel.tsx");
		expect(text).toContain("`${r.model}:${r.source}:${r.updatedAt}:${i}`");
	});
});
