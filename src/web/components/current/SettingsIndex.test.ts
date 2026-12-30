import { describe, expect, test } from "bun:test";
import { goToSection, sectionEntries } from "./SettingsIndex.js";

function heading(text: string) {
	const attrs = new Map<string, string>();
	const calls: string[] = [];
	return {
		textContent: text,
		attrs,
		calls,
		hasAttribute: (k: string) => attrs.has(k),
		setAttribute: (k: string, v: string) => void attrs.set(k, v),
		scrollIntoView: () => void calls.push("scroll"),
		focus: () => void calls.push("focus"),
	};
}

describe("the Settings section index", () => {
	test("lists the page's h2 headings in order and skips empty ones", () => {
		const hs = [heading("API keys"), heading("  "), heading(" Appearance ")];
		const root = { querySelectorAll: () => hs } as unknown as ParentNode;
		expect(sectionEntries(root).map((e) => e.label)).toEqual(["API keys", "Appearance"]);
	});

	test("choosing a section scrolls to it, then focuses its heading, which is made focusable", () => {
		const h = heading("Appearance");
		goToSection(h as unknown as HTMLElement);
		expect(h.attrs.get("tabindex")).toBe("-1");
		expect(h.calls).toEqual(["scroll", "focus"]);
	});

	test("a heading that already has a tabindex keeps it", () => {
		const h = heading("X");
		h.attrs.set("tabindex", "0");
		goToSection(h as unknown as HTMLElement);
		expect(h.attrs.get("tabindex")).toBe("0");
	});
});
