/**
 * Renders a stored analysis report as the day's work log markdown (AGEN-166, W8). Pure and deterministic: the same
 * report gives the same text, in English. Nothing rendered is stored. Model text is escaped for markdown and HTML, and
 * a URL in it never becomes a link: this is the whole reason the log can be copied or downloaded without a second look.
 */
import type {
	AnalysisItem,
	AnalysisReport,
	AnalysisVerification,
} from "../../../../shared/analysis-report.js";
import type { WorklogOverCapSession } from "../../../../shared/analysis-worklog.js";

const VERIFICATION_WORDS: Record<AnalysisVerification, string> = {
	record_verified: "recorded",
	agent_claimed: "agent's claim only",
	awaiting_acceptance: "awaiting your acceptance",
};

const OUTCOME_WORDS = { passed: "passed", failed: "failed", unknown: "result unknown" } as const;

/** Escapes one run of model or session text so it renders as itself and links nothing. */
export function escapeLogText(text: string): string {
	return text
		.replace(/\r\n?|\n/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/([\\`*_{}[\]()#+!|~-])/g, "\\$1")
		.replace(/:\/\//g, ":\\/\\/")
		.replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\\.`)
		.replace(/@/g, "&#64;")
		.trim();
}

function line(item: AnalysisItem, label?: string): string {
	const tail = label ? ` (${label})` : "";
	const detail = item.detail ? ` ${escapeLogText(item.detail)}` : "";
	return `- ${escapeLogText(item.summary)}${tail}${detail}`;
}

export interface WorklogRenderInput {
	date: string;
	report: AnalysisReport;
	includedSessionCount: number;
	overCap: readonly WorklogOverCapSession[];
	mayHaveMore: boolean;
}

export function renderWorklogMarkdown(input: WorklogRenderInput): string {
	const { report } = input;
	const out: string[] = [`# Work log, ${input.date}`, "", escapeLogText(report.overview), ""];
	const section = (title: string, lines: string[]) => {
		if (lines.length === 0) return;
		out.push(`## ${title}`, "", ...lines, "");
	};
	section(
		"Done",
		report.accomplishments.map((a) => line(a, VERIFICATION_WORDS[a.verification])),
	);
	section(
		"Checks",
		report.validations.map((v) => line(v, OUTCOME_WORDS[v.outcome])),
	);
	section(
		"Still open",
		report.unfinished.map((u) => line(u)),
	);
	section(
		"Decisions",
		report.decisions.map((d) => line(d)),
	);
	out.push("---", "");
	out.push(
		`Covers ${input.includedSessionCount} session${input.includedSessionCount === 1 ? "" : "s"}.`,
	);
	if (input.overCap.length > 0 || input.mayHaveMore) {
		const names = input.overCap.map((s) => escapeLogText(s.label));
		const listed =
			names.length > 0 ? ` Not covered: ${names.join(", ")}` : " Not covered: other sessions";
		out.push(`${listed}${input.mayHaveMore ? " and maybe more" : ""}.`);
	}
	return `${out.join("\n").trimEnd()}\n`;
}
