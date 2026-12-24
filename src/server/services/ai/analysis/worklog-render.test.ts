import { describe, expect, test } from "bun:test";
import type { AnalysisReport } from "../../../../shared/analysis-report.js";
import { escapeLogText, renderWorklogMarkdown } from "./worklog-render.js";

const report = (overrides: Partial<AnalysisReport> = {}): AnalysisReport => ({
	overview: "Fixed the importer.",
	accomplishments: [
		{ summary: "Patched parser", evidence: ["S1E1"], verification: "record_verified" },
		{
			summary: "Wrote docs",
			detail: "In the readme.",
			evidence: ["S1E2"],
			verification: "agent_claimed",
		},
	],
	validations: [{ summary: "Unit tests", evidence: ["S1E3"], outcome: "passed" }],
	unfinished: [{ summary: "Retry logic", evidence: ["S1E4"] }],
	decisions: [{ summary: "Keep the old API", evidence: ["S1E5"] }],
	...overrides,
});

const input = (r: AnalysisReport) => ({
	date: "2026-12-22",
	report: r,
	includedSessionCount: 2,
	overCap: [],
	mayHaveMore: false,
});

describe("work log renderer", () => {
	test("renders sections in a fixed order, in English, with verification words", () => {
		const text = renderWorklogMarkdown(input(report()));
		expect(text.startsWith("# Work log, 2026-12-22\n")).toBe(true);
		const order = ["## Done", "## Checks", "## Still open", "## Decisions"].map((h) =>
			text.indexOf(h),
		);
		expect(order.every((i) => i > 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(text).toContain("(recorded)");
		expect(text).toContain("(agent's claim only)");
		expect(text).toContain("(passed)");
		expect(renderWorklogMarkdown(input(report()))).toBe(text);
	});

	test("escapes markdown and HTML and links nothing", () => {
		const hostile = report({
			overview:
				"<script>alert(1)</script> see [x](https://evil.example/a) http://evil.example www.evil.example",
			accomplishments: [
				{
					summary: "![img](http://evil.example/p.png) **bold**\n# heading",
					evidence: [],
					verification: "agent_claimed",
				},
			],
		});
		const text = renderWorklogMarkdown(input(hostile));
		expect(text).not.toContain("<script>");
		expect(text).not.toMatch(/\]\(/);
		expect(text).not.toContain("http://");
		expect(text).not.toContain("https://");
		expect(text).not.toMatch(/\bwww\./);
		expect(text).not.toMatch(/^# heading/m);
		expect(text).toContain("&lt;script&gt;");
	});

	test("escapeLogText leaves plain words alone", () => {
		expect(escapeLogText("plain words 123")).toBe("plain words 123");
	});

	test("says what was not covered, and that there may be more", () => {
		const text = renderWorklogMarkdown({
			...input(report()),
			overCap: [{ sessionId: "s9", label: "Side *project*" }],
			mayHaveMore: true,
		});
		expect(text).toContain("Not covered: Side \\*project\\* and maybe more.");
	});

	test("empty sections are left out", () => {
		const text = renderWorklogMarkdown(
			input(report({ validations: [], unfinished: [], decisions: [] })),
		);
		expect(text).not.toContain("## Checks");
		expect(text).not.toContain("## Decisions");
	});
});
