import { describe, expect, test } from "bun:test";
import { codexObserverLabel } from "./codex-observer-label.js";

const SUFFIX = "(as of this supervisor's start)";

describe("codexObserverLabel (D18)", () => {
	test("the five inputs give exactly these five labels, as a set", () => {
		const got = new Set(
			[
				["codex_observer_full"],
				["codex_observer_structural"],
				["codex_observer_structural", "codex_native_hooks_seen"],
				["codex_observer_off"],
				["managed_codex"],
			].map(codexObserverLabel),
		);
		expect(got).toEqual(
			new Set([
				"Codex observer: full content (as of this supervisor's start)",
				"Codex observer: event names and ids only, for enrolled threads. Native Codex hooks are a separate channel. (as of this supervisor's start)",
				"Codex observer: event names and ids only, for enrolled threads. Native Codex hooks are a separate channel. Native Codex hooks are installed on this machine and report full content. (as of this supervisor's start)",
				"Codex observer: off (as of this supervisor's start)",
				null,
			]),
		);
	});

	test("every label ends with the suffix", () => {
		for (const features of [
			["codex_observer_full"],
			["codex_observer_structural"],
			["codex_observer_structural", "codex_native_hooks_seen"],
			["codex_observer_off"],
			["codex_observer_off", "codex_native_hooks_seen"],
		]) {
			expect(codexObserverLabel(features)?.endsWith(SUFFIX)).toBe(true);
		}
	});

	test("an older supervisor with no feature has no label", () => {
		expect(codexObserverLabel(["managed_codex"])).toBeNull();
		expect(codexObserverLabel([])).toBeNull();
	});

	test("the native-hooks sentence belongs to the structural label only", () => {
		expect(codexObserverLabel(["codex_observer_full", "codex_native_hooks_seen"])).not.toContain(
			"installed on this machine",
		);
	});
});
