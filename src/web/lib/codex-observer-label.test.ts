import { describe, expect, test } from "bun:test";
import { codexObserverLabel } from "./codex-observer-label.js";

describe("codexObserverLabel", () => {
	test("each mode has its own words and says when it was fixed", () => {
		const labels = ["full", "structural", "off"].map((m) =>
			codexObserverLabel([`codex_observer_${m}`]),
		);
		expect(new Set(labels).size).toBe(3);
		for (const label of labels) expect(label).toContain("(as of this supervisor's start)");
		expect(labels[1]).toContain("only enrolled threads");
	});

	test("native hooks seen adds one sentence", () => {
		const label = codexObserverLabel(["codex_observer_off", "codex_native_hooks_seen"]);
		expect(label).toContain("Codex's own hooks were also found");
	});

	test("an older supervisor with no feature has no label", () => {
		expect(codexObserverLabel(["managed_codex"])).toBeNull();
	});

	test("an unrelated feature list does not mention the native hooks", () => {
		expect(codexObserverLabel(["codex_observer_full"])).not.toContain("own hooks");
	});
});
