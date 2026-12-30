/**
 * Renders a stored analysis report as the day's work log (AGEN-166, W8). Pure and deterministic: the same report
 * gives the same text, in English. Two styles from one builder:
 * - `markdown`: model text is escaped for markdown and HTML, and a URL in it never becomes a link. This is why the
 *   log can be downloaded without a second look. Nothing rendered this way is stored.
 * - `draft`: plain text a person can edit and copy. Links and mentions are broken up visibly instead of escaped.
 *   It names no session, because a saved edit must not outlive the consent of a session the log didn't read.
 */
import type {
	AnalysisItem,
	AnalysisReport,
	AnalysisVerification,
} from "../../../../shared/analysis-report.js";
import {
	WORKLOG_EDIT_MAX_CHARS,
	type WorklogOverCapSession,
} from "../../../../shared/analysis-worklog.js";
import { cutText } from "../../storage-text.js";
import { formatUntrustedInline } from "../untrusted-text.js";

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

type Style = "markdown" | "draft";

/**
 * One run of model or session text for a plain draft. Invisible characters go first (`formatUntrustedInline`), so
 * none can hide a link from the breaking that follows.
 */
export function plainLogText(text: string): string {
	return formatUntrustedInline(text)
		.replace(/\](?=[([:])/g, "] ")
		.replace(/:\/\//g, ":// ")
		.replace(/www\./gi, (m) => `${m} `)
		.replace(/@/g, "(at)")
		.trim();
}

const STYLES = {
	markdown: {
		text: escapeLogText,
		verification: VERIFICATION_WORDS,
		headings: { done: "Done", checks: "Checks", open: "Still open", decisions: "Decisions" },
	},
	draft: {
		text: plainLogText,
		// "recorded" is AgentPulse's own check, and wouldn't be true of words a person changed.
		verification: {
			record_verified: undefined,
			agent_claimed: VERIFICATION_WORDS.agent_claimed,
			awaiting_acceptance: "not yet confirmed",
		},
		headings: {
			done: "What was done",
			checks: "What was checked",
			open: "Unfinished",
			decisions: "Decisions",
		},
	},
} as const;

function line(style: Style, item: AnalysisItem, label?: string): string {
	const { text } = STYLES[style];
	const tail = label ? ` (${label})` : "";
	const detail = item.detail ? ` ${text(item.detail)}` : "";
	return `- ${text(item.summary)}${tail}${detail}`;
}

export interface WorklogRenderInput {
	date: string;
	report: AnalysisReport;
	includedSessionCount: number;
	overCap: readonly WorklogOverCapSession[];
	mayHaveMore: boolean;
}

/** The title, the overview and the four sections: everything both styles share. */
function body(style: Style, date: string, report: AnalysisReport): string[] {
	const { text, verification, headings } = STYLES[style];
	const out: string[] = [`# Work log, ${date}`, "", text(report.overview), ""];
	const section = (title: string, lines: string[]) => {
		if (lines.length === 0) return;
		out.push(`## ${title}`, "", ...lines, "");
	};
	section(
		headings.done,
		report.accomplishments.map((a) => line(style, a, verification[a.verification])),
	);
	section(
		headings.checks,
		report.validations.map((v) => line(style, v, OUTCOME_WORDS[v.outcome])),
	);
	section(
		headings.open,
		report.unfinished.map((u) => line(style, u)),
	);
	section(
		headings.decisions,
		report.decisions.map((d) => line(style, d)),
	);
	return out;
}

const finish = (out: string[]) => `${out.join("\n").trimEnd()}\n`;

export function renderWorklogDraft(input: { date: string; report: AnalysisReport }): string {
	return cutText(finish(body("draft", input.date, input.report)), WORKLOG_EDIT_MAX_CHARS);
}

export function renderWorklogMarkdown(input: WorklogRenderInput): string {
	const out = body("markdown", input.date, input.report);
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
	return finish(out);
}
