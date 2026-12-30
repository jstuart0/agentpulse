/**
 * Analysis text (reports, labels, session names) is agent- and file-supplied, so it is shown only as React text
 * (AGEN-165). No file of the analysis UI may use raw HTML or the Markdown renderer.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dir, "..");
const FILES = [
	"pages/AnalysisPage.tsx",
	"pages/analysis-view-state.ts",
	"pages/WorklogTab.tsx",
	"pages/worklog-view-state.ts",
	"lib/analysis-copy.ts",
	"components/CopyFallback.tsx",
	"components/analysis/WorklogDay.tsx",
	"components/analysis/WorklogEditor.tsx",
	"components/analysis/WorklogVersions.tsx",
	"pages/worklog-edit-state.ts",
	"lib/worklog-draft.ts",
	"hooks/useWorklogDay.ts",
	"components/session-detail/AnalysisConsentToggle.tsx",
	"components/session-detail/AnalysisConsentSwitch.tsx",
	"components/analysis/ReportBody.tsx",
	"components/analysis/analysis-tabs.tsx",
];

describe("analysis UI renders text only", () => {
	test("population floor: the page and the toggle exist", () => {
		const names = readdirSync(join(WEB, "pages"));
		expect(names).toContain("AnalysisPage.tsx");
		expect(names).toContain("WorklogTab.tsx");
		expect(readdirSync(join(WEB, "components/session-detail"))).toContain(
			"AnalysisConsentToggle.tsx",
		);
	});

	for (const file of FILES) {
		test(`${file} has no raw HTML, Markdown renderer or inner-HTML write`, () => {
			const text = readFileSync(join(WEB, file), "utf8");
			expect(text).not.toContain("dangerouslySetInnerHTML");
			expect(text).not.toMatch(/MarkdownContent/);
			expect(text).not.toMatch(/\.innerHTML\s*=/);
		});
	}

	test("the overflow menu's consent code is the toggle component, not raw markup", () => {
		const menu = readFileSync(
			join(WEB, "components/session-detail/SessionOverflowMenu.tsx"),
			"utf8",
		);
		expect(menu).toContain("AnalysisConsentSwitch");
		expect(menu).not.toContain("dangerouslySetInnerHTML");
	});
});
