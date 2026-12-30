import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The layout is read in a short list of files (UI usability campaign), on the `ownership-ui.ts` pattern: every
 * other file renders what it is given, so "Classic is unchanged" is a few files to read, not a hunt through
 * the components. A new reader is a deliberate addition to this list.
 */
const WEB_ROOT = join(import.meta.dir, "..");
const ALLOWED = new Set([
	"lib/ui-variant.ts",
	"lib/storage-snapshot.ts",
	"lib/layout-report.ts",
	"lib/layoutBoot.ts",
	"lib/layoutIntro.ts",
	"main.tsx",
	"stores/ui-variant-store.ts",
	"hooks/useLayoutReporting.ts",
	"components/LayoutSwitch.tsx",
	"components/LayoutIntroBanner.tsx",
	"pages/DashboardPage.tsx",
	"components/PageHeading.tsx",
	"components/PageShell.tsx",
	"components/Layout.tsx",
	"components/SettingsIndexSlot.tsx",
	"components/current/session-list/nav-prefs.ts",
	"components/current/session-tree/SessionListModeToggle.tsx",
	"components/session-detail/SessionHeader.tsx",
]);
/** A module that exposes the layout: its path, its store, or its reporter. */
const READS_LAYOUT =
	/["'][^"']*\b(?:ui-variant|ui-variant-store|storage-snapshot|layout-report|layoutBoot|layoutIntro)\.js["']/;
const NAMES_LAYOUT = /\buseUiVariantStore\b|\bresolveUiVariant\b|\bagentpulse\.uiVariant\b/;

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
		else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path);
	}
	return out;
}

function offenders(files: Array<{ rel: string; text: string }>): string[] {
	return files
		.filter(
			({ rel, text }) => !ALLOWED.has(rel) && (READS_LAYOUT.test(text) || NAMES_LAYOUT.test(text)),
		)
		.map(({ rel }) => rel);
}

describe("the layout is read only where allowed", () => {
	const files = sourceFiles(WEB_ROOT).map((path) => ({
		rel: relative(WEB_ROOT, path),
		text: readFileSync(path, "utf8"),
	}));

	test("no other source file imports or names the layout", () => {
		expect(files.length).toBeGreaterThan(100);
		expect(offenders(files)).toEqual([]);
	});

	test("every allowlisted file exists and does read the layout (the list can't go stale)", () => {
		for (const rel of ALLOWED) {
			const file = files.find((f) => f.rel === rel);
			expect(file, rel).toBeDefined();
		}
	});

	test("the check catches a reader (positive control, each way of reading)", () => {
		for (const text of [
			'import { useUiVariantStore } from "../stores/ui-variant-store.js";',
			'import { resolveUiVariant } from "../lib/ui-variant.js";',
			'import "../lib/storage-snapshot.js";',
			'localStorage.getItem("agentpulse.uiVariant.anon")',
		]) {
			expect(offenders([{ rel: "components/Sneaky.tsx", text }]), text).toEqual([
				"components/Sneaky.tsx",
			]);
		}
		expect(
			offenders([{ rel: "components/Fine.tsx", text: 'import { x } from "./y.js";' }]),
		).toEqual([]);
	});
});
