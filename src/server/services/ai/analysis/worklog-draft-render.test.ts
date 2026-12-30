/** The plain draft style of a day's log (AGEN-166): what an editor opens with and Copy takes. */
import { describe, expect, test } from "bun:test";
import type { AnalysisReport } from "../../../../shared/analysis-report.js";
import { WORKLOG_EDIT_MAX_CHARS } from "../../../../shared/analysis-worklog.js";
import { plainLogText, renderWorklogDraft, renderWorklogMarkdown } from "./worklog-render.js";

const report: AnalysisReport = {
	overview: "Fixed the importer (v2) - see #12 and snake_case.",
	accomplishments: [
		{ summary: "Patched parser", evidence: ["S1E1"], verification: "record_verified" },
		{
			summary: "Wrote docs",
			detail: "In the readme.",
			evidence: [],
			verification: "agent_claimed",
		},
		{ summary: "Retuned cache", evidence: [], verification: "awaiting_acceptance" },
	],
	validations: [{ summary: "Unit tests", evidence: ["S1E3"], outcome: "passed" }],
	unfinished: [{ summary: "Retry logic", evidence: [] }],
	decisions: [{ summary: "Keep the old API", evidence: [] }],
};

const draft = (r: AnalysisReport = report) => renderWorklogDraft({ date: "2026-12-22", report: r });

/** Anything a markdown reader would turn into a link or a mention. */
const LINKS = [/\]\(/, /\]\[/, /\]:/, /:\/\/\S/, /www\.\S/i, /@/];

describe("draft style", () => {
	test("reads as plain text with the page's headings and no verification stamp", () => {
		expect(draft()).toBe(
			[
				"# Work log, 2026-12-22",
				"",
				"Fixed the importer (v2) - see #12 and snake_case.",
				"",
				"## What was done",
				"",
				"- Patched parser",
				"- Wrote docs (agent's claim only) In the readme.",
				"- Retuned cache (not yet confirmed)",
				"",
				"## What was checked",
				"",
				"- Unit tests (passed)",
				"",
				"## Unfinished",
				"",
				"- Retry logic",
				"",
				"## Decisions",
				"",
				"- Keep the old API",
				"",
			].join("\n"),
		);
		expect(draft()).not.toContain("\\");
		expect(draft()).not.toContain("(recorded)");
	});

	test("names no session the log didn't read and carries no coverage line", () => {
		const markdown = renderWorklogMarkdown({
			date: "2026-12-22",
			report,
			includedSessionCount: 2,
			overCap: [{ sessionId: "s9", label: "UNREADSESSIONNAME" }],
			mayHaveMore: true,
		});
		expect(markdown).toContain("UNREADSESSIONNAME");
		expect(draft()).not.toContain("UNREADSESSIONNAME");
		expect(draft()).not.toContain("Covers");
	});

	test("nothing in it links or mentions, even split by an invisible character", () => {
		const hostile = [
			"[click](http://evil.example)",
			"[click][ref]",
			"[ref]: https://evil.example",
			"www.evil.example and WWW.Evil.example",
			"ping @someone or a@b.example",
			"[split]\u200b(http:\u2060//evil.example)",
			"ww\u200bw.evil.example \u00ad@\u200dhidden",
			"<img src=x>\nsecond line",
			"]](//x) ][][",
		];
		for (const text of hostile) {
			const out = draft({
				overview: text,
				accomplishments: [
					{ summary: text, detail: text, evidence: [], verification: "record_verified" },
				],
				validations: [{ summary: text, evidence: [], outcome: "unknown" }],
				unfinished: [{ summary: text, evidence: [] }],
				decisions: [{ summary: text, evidence: [] }],
			});
			for (const link of LINKS) expect(out).not.toMatch(link);
			expect(out).not.toMatch(/[<>\u00ad\u200b-\u200f\u2060]/);
		}
		expect(plainLogText("[a](b) @x http://c www.d")).toBe("[a] (b) (at)x http:// c www. d");
	});

	test("an oversize report is cut to the edit cap without splitting a character", () => {
		const out = draft({ ...report, overview: "\u{1F600}".repeat(WORKLOG_EDIT_MAX_CHARS) });
		expect(out.length).toBeLessThanOrEqual(WORKLOG_EDIT_MAX_CHARS);
		expect(out.length).toBeGreaterThan(WORKLOG_EDIT_MAX_CHARS - 2);
		// No high surrogate left without its pair.
		expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});

	test("the markdown style is unchanged", () => {
		expect(
			renderWorklogMarkdown({
				date: "2026-12-22",
				report: {
					...report,
					overview: "a [x](http://e.com) www.e.com @bob <b> #1",
					accomplishments: [report.accomplishments[0] as AnalysisReport["accomplishments"][0]],
					validations: [],
					unfinished: [],
					decisions: [],
				},
				includedSessionCount: 1,
				overCap: [],
				mayHaveMore: false,
			}),
		).toBe(
			"# Work log, 2026-12-22\n\na \\[x\\]\\(http:\\/\\/e.com\\) www\\.e.com &#64;bob &lt;b&gt; \\#1\n\n## Done\n\n- Patched parser (recorded)\n\n---\n\nCovers 1 session.\n",
		);
	});
});
