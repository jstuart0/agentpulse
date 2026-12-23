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
	EXCLUSION_LABEL,
	PURGE_REASON_LABEL,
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
