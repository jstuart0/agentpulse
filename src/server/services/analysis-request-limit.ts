/**
 * Request limits for the analysis routes (AGEN-165, D12): a create can start paid model calls (3 a minute per
 * subject), a preview reads the events table (20 a minute, its own bucket). In memory: a restart clears them and
 * each replica counts for itself; the durable one-run slot and the daily quota are the real bound.
 */
import { FixedWindowCounter } from "./util/fixed-window-counter.js";

export const ANALYSIS_CREATE_LIMIT_PER_MINUTE = 3;
export const ANALYSIS_PREVIEW_LIMIT_PER_MINUTE = 20;
export const ANALYSIS_CONSENT_LIMIT_PER_MINUTE = 30;
export const WORKLOG_WRITE_LIMIT_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

const create = new FixedWindowCounter(WINDOW_MS);
const preview = new FixedWindowCounter(WINDOW_MS);
const consentWrites = new FixedWindowCounter(WINDOW_MS);
const worklogWrites = new FixedWindowCounter(WINDOW_MS);

export function tryConsumeAnalysisCreate(subject: string): boolean {
	return create.tryConsume(subject, ANALYSIS_CREATE_LIMIT_PER_MINUTE);
}

export function tryConsumeAnalysisPreview(subject: string): boolean {
	return preview.tryConsume(subject, ANALYSIS_PREVIEW_LIMIT_PER_MINUTE);
}

/** A consent grant or withdrawal takes the admin lock, so it is limited per caller before it asks for it. */
export function tryConsumeAnalysisConsentWrite(caller: string): boolean {
	return consentWrites.tryConsume(caller, ANALYSIS_CONSENT_LIMIT_PER_MINUTE);
}

export function consentRetryAfterSeconds(caller: string): number {
	return Math.max(1, Math.ceil(consentWrites.msUntilWindowEnds(caller) / 1000));
}

/** Saving, choosing and deleting a work-log version share one allowance per subject (AGEN-166). */
export function tryConsumeWorklogWrite(subject: string): boolean {
	return worklogWrites.tryConsume(subject, WORKLOG_WRITE_LIMIT_PER_MINUTE);
}

export function worklogWriteRetryAfterSeconds(subject: string): number {
	return Math.max(1, Math.ceil(worklogWrites.msUntilWindowEnds(subject) / 1000));
}

export function analysisRetryAfterSeconds(kind: "create" | "preview", subject: string): number {
	const counter = kind === "create" ? create : preview;
	return Math.max(1, Math.ceil(counter.msUntilWindowEnds(subject) / 1000));
}

// ── Test-only seams (check-no-test-seam-leaks.ts) ───────────────────────────
export function _resetAnalysisLimitsForTest(): void {
	create.reset();
	preview.reset();
	consentWrites.reset();
	worklogWrites.reset();
}
