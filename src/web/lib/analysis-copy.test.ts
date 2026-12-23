import { describe, expect, test } from "bun:test";
import {
	ANALYSIS_ERROR_CODES,
	ANALYSIS_PURGE_REASONS,
	ANALYSIS_REFUSAL_CODES,
	ANALYSIS_RUN_STATUSES,
	ANALYSIS_SESSION_EXCLUSIONS,
	ANALYSIS_VALIDATION_OUTCOMES,
	ANALYSIS_VERIFICATION_STATUSES,
} from "../../shared/analysis-report.js";
import { WORKLOG_DAY_STATES, WORKLOG_REFUSAL_CODES } from "../../shared/analysis-worklog.js";
import {
	CONSENT,
	EXCLUSION_LABEL,
	PAGE,
	PURGE_REASON_LABEL,
	PURGE_REASON_SHORT,
	REFUSAL_LABEL,
	RUN_ERROR_LABEL,
	RUN_STATUS_LABEL,
	VALIDATION_OUTCOME_LABEL,
	VERIFICATION_LABEL,
	WORKLOG_DAY_BODY,
	WORKLOG_DAY_STATE_LABEL,
	WORKLOG_REFUSAL_LABEL,
} from "./analysis-copy.js";

const keys = (o: object) => Object.keys(o).sort();
const sorted = (l: readonly string[]) => [...l].sort();

describe("analysis copy covers every code", () => {
	test("status, verification, outcome, exclusion, purge", () => {
		expect(keys(RUN_STATUS_LABEL)).toEqual(sorted(ANALYSIS_RUN_STATUSES));
		expect(keys(VERIFICATION_LABEL)).toEqual(sorted(ANALYSIS_VERIFICATION_STATUSES));
		expect(keys(VALIDATION_OUTCOME_LABEL)).toEqual(sorted(ANALYSIS_VALIDATION_OUTCOMES));
		expect(keys(EXCLUSION_LABEL)).toEqual(sorted(ANALYSIS_SESSION_EXCLUSIONS));
		expect(keys(PURGE_REASON_LABEL)).toEqual(sorted(ANALYSIS_PURGE_REASONS));
	});

	test("run error codes and refusal codes", () => {
		expect(keys(RUN_ERROR_LABEL)).toEqual(sorted(ANALYSIS_ERROR_CODES));
		expect(keys(REFUSAL_LABEL)).toEqual(sorted(ANALYSIS_REFUSAL_CODES));
	});

	test("work log day states and refusal codes", () => {
		expect(keys(WORKLOG_DAY_STATE_LABEL)).toEqual(sorted(WORKLOG_DAY_STATES));
		expect(keys(WORKLOG_DAY_BODY)).toEqual(sorted(WORKLOG_DAY_STATES));
		expect(keys(WORKLOG_REFUSAL_LABEL)).toEqual(sorted(WORKLOG_REFUSAL_CODES));
		for (const text of [
			...Object.values(WORKLOG_DAY_STATE_LABEL),
			...Object.values(WORKLOG_REFUSAL_LABEL),
		]) {
			expect(text.length).toBeGreaterThan(3);
			expect(text).not.toMatch(/[<>]/);
		}
	});

	test("no sentence is empty or carries markup", () => {
		for (const table of [
			RUN_STATUS_LABEL,
			VERIFICATION_LABEL,
			VALIDATION_OUTCOME_LABEL,
			EXCLUSION_LABEL,
			PURGE_REASON_LABEL,
			RUN_ERROR_LABEL,
			REFUSAL_LABEL,
		]) {
			for (const text of Object.values(table)) {
				expect(text.length).toBeGreaterThan(3);
				expect(text).not.toMatch(/[<>]/);
			}
		}
	});
});

describe("consent and reads copy", () => {
	test("the short purge reasons cover every purge reason", () => {
		expect(keys(PURGE_REASON_SHORT)).toEqual(sorted(ANALYSIS_PURGE_REASONS));
	});

	test("the consent help says what is sent and who in a team can read it", () => {
		expect(CONSENT.help).toContain(
			"A report reads its recorded prompts, messages and tool activity and sends excerpts of them to the model provider set up for this AgentPulse.",
		);
		expect(CONSENT.help).toContain(
			"In team mode, an admin can read every report that includes this session.",
		);
		expect(PAGE.adminNote).toBe(
			"Admins can read every report, including ones other people started.",
		);
	});

	test("the reads note is the loader's real limits", () => {
		expect(PAGE.readsNote).toBe(
			"AgentPulse reads up to 300 key events and 800 actions per session, newest first, from the session's newest 50,000 events.",
		);
	});

	test("coverage text has plurals and a truncated note", () => {
		expect(PAGE.coverageUsed(1, 1)).toBe("1 key event, 1 action read");
		expect(PAGE.coverageUsed(2, 0)).toBe("2 key events, 0 actions read");
		expect(PAGE.coverageTruncated).toMatch(/had more than a report reads/);
	});
});

describe("consent confirmation copy", () => {
	test("names the session and the count, and says it can't be undone", () => {
		expect(CONSENT.confirmTitle("slim-frog")).toBe("Remove slim-frog from analysis reports?");
		expect(CONSENT.confirmBody(2)).toBe(
			"This deletes 2 finished reports that include it. Turning it back on won't restore them.",
		);
		expect(CONSENT.confirmBody(1)).toContain("1 finished report that includes it");
		expect(CONSENT.confirmBody(2)).toContain("that include it");
	});
});
