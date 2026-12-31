/**
 * The session header says the session's state once. The operational badge is
 * the authoritative answer (it already counts the raw isWorking flag), so no
 * second chip may spell a state word next to it. The header is a React
 * component and the harness has no DOM, so this reads its source: if a chip
 * driven by the raw flag comes back, this fails.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "SessionHeader.tsx"), "utf-8");
// JSX text and string literals, comments removed
const withoutComments = (text: string) =>
	text
		.replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");
const code = withoutComments(source);

describe("SessionHeader says the state once", () => {
	test("exactly one StatusBadge, fed the operational status", () => {
		expect(code.match(/<StatusBadge\b/g)?.length).toBe(1);
		expect(code).toMatch(/<StatusBadge status=\{operationalStatus\}/);
	});

	test("no chip is driven by the raw isWorking flag, and the tab bar takes none", () => {
		expect([...code.matchAll(/session\.isWorking/g)].length).toBe(0);
		expect(code).not.toMatch(/isWorking=/);
		const tabBar = readFileSync(join(import.meta.dir, "WorkspaceTabBar.tsx"), "utf-8");
		expect(tabBar).not.toMatch(/isWorking|Working/);
		// the removed chip: a pulsing dot beside the word "working"
		expect(code).not.toMatch(/animate-pulse-dot[\s\S]{0,80}working/);
	});

	test("no hard-coded state word sits in the header row as JSX text", () => {
		for (const word of ["working", "waiting", "idle"]) {
			expect({ word, found: new RegExp(`>\\s*${word}\\s*<`, "i").test(code) }).toEqual({
				word,
				found: false,
			});
		}
	});
});

describe("a state is spelled only by the badge's copy table", () => {
	const STATE_WORDS = ["working", "waiting", "idle", "error"];
	const ROOT = join(import.meta.dir, "..", "..");
	/** The session page's own source: the Overview grid is inline there. */
	const page = readFileSync(join(ROOT, "pages", "SessionDetailPage.tsx"), "utf-8");

	test("the Overview's Status field is the operational badge, not the raw lifecycle value", () => {
		expect(page).toMatch(
			/label="Status"[\s\S]{0,80}<StatusBadge status=\{opStatus as OperationalStatus\}/,
		);
		expect(page).not.toMatch(/label="Status" value=\{session\.status\}/);
	});

	test("no component in the session page folder draws a state word as JSX text or a pill label", () => {
		const dir = join(ROOT, "components", "session-detail");
		for (const file of ["WorkspaceTabBar.tsx", "SessionHeader.tsx"]) {
			const text = withoutComments(readFileSync(join(dir, file), "utf-8"));
			for (const word of STATE_WORDS) {
				expect({
					file,
					word,
					found: new RegExp(`["'>]\\s*${word}\\s*["'<]`, "i").test(text),
				}).toEqual({
					file,
					word,
					found: false,
				});
			}
		}
	});

	test("the badge's own table is where the state words live", () => {
		const badge = readFileSync(join(ROOT, "components", "StatusBadge.tsx"), "utf-8");
		for (const word of STATE_WORDS) expect(badge).toMatch(new RegExp(`\\b${word}:`));
	});
});
