/**
 * Daily work log contract (AGEN-166): one log per person per local day, built from the sessions the person
 * consented to analysis reports for. A person may save their own plain-text versions of a day and choose which
 * one is in use. Based on an idea by ChenLiangzai97 in their fork. Every timestamp is an ISO-8601 Z instant; dates are `YYYY-MM-DD` in the zone
 * the person had on that date.
 */
import type { AnalysisRunResponse, AnalysisRunStatus } from "./analysis-report.js";

/** Sessions a log reads; more consented sessions with activity that day are listed as not covered. */
export const WORKLOG_MAX_SESSIONS = 8;
/** Candidates read in one statement: the covered ones plus the not-covered list. */
export const WORKLOG_CANDIDATE_LIMIT = 20;
/** Person-requested generations per date. */
export const WORKLOG_MANUAL_LIMIT = 5;
/** The days list covers at most this many dates in one read. */
export const WORKLOG_MAX_LIST_DAYS = 31;
/** A saved edit's size, in UTF-16 units; the draft offered for editing is cut to it too. */
export const WORKLOG_EDIT_MAX_CHARS = 64_000;
/** Saved edits kept per generated log; the oldest goes when one more is saved. */
export const WORKLOG_EDITS_PER_RUN = 20;

export const WORKLOG_REFUSAL_CODES = [
	"worklog_date_not_allowed",
	"worklog_manual_limit",
	"worklog_disabled",
	"invalid_timezone",
	"invalid_date",
	"invalid_body",
	"human_required",
	"not_owner",
	"run_in_progress",
	"daily_run_limit",
	"busy",
	"ai_disabled",
	"ai_paused",
	"analysis_disabled",
	"rate_limited",
	"shutting_down",
	"bad_origin",
	"worklog_version_conflict",
	"worklog_version_gone",
	"worklog_version_not_found",
	"worklog_text_too_long",
] as const;
export type WorklogRefusalCode = (typeof WORKLOG_REFUSAL_CODES)[number];

export interface WorklogRefusalBody {
	error: WorklogRefusalCode;
	retryAfterSeconds?: number;
}

export interface WorklogPendingZone {
	effectiveFrom: string;
	timezone: string;
}

export interface WorklogSettings {
	enabled: boolean;
	/** The local date the log was most recently turned on; null before the first time. */
	enabledOn: string | null;
	/** The zone in force now; null before the first save. */
	timezone: string | null;
	/** A zone change that takes effect on `effectiveFrom`. */
	pending: WorklogPendingZone | null;
	/** What the settings form pre-fills when `timezone` is null. */
	serverTimezone: string;
}

export interface WorklogSettingsInput {
	enabled: boolean;
	timezone: string;
}

/** `log`: a finished log. `tombstone`: it exists but may not be shown. `pending`/`failed`: the newest run isn't done. */
export const WORKLOG_DAY_STATES = [
	"log",
	"tombstone",
	"no_sessions",
	"pending",
	"failed",
	"none",
] as const;
export type WorklogDayState = (typeof WORKLOG_DAY_STATES)[number];

export interface WorklogDayEntry {
	date: string;
	state: WorklogDayState;
	runId: string | null;
	status: AnalysisRunStatus | null;
	errorCode: string | null;
	/** Set on a `log` whose version in use is the person's own edit. */
	edited?: boolean;
}

export interface WorklogDaysResponse {
	days: WorklogDayEntry[];
}

export interface WorklogOverCapSession {
	sessionId: string;
	label: string;
}

export interface WorklogDayView {
	date: string;
	timezone: string | null;
	state: WorklogDayState;
	/** The run behind the log, or its tombstone. Never an older run in place of a hidden one. */
	run: AnalysisRunResponse | null;
	/** Rendered on read from the structured report: English, escaped, no links. Null unless `state` is `log`. */
	markdown: string | null;
	/** Consented sessions with activity that day that this log didn't read. */
	overCap: WorklogOverCapSession[];
	/** 20 candidates came back, so there may be more than the ones listed. */
	mayHaveMore: boolean;
	/** The newest run for the date, for "generating" and "failed" copy. */
	latest: { status: AnalysisRunStatus; errorCode: string | null } | null;
	manualUsed: number;
	manualLimit: number;
	// The editing fields are optional because an older server omits them.
	/** Changes on every save, choice or deletion; sent back as `baseToken`. Null: nobody has chosen. */
	choiceToken?: string | null;
	/** The caller's own day, and the shown version can be edited. */
	canEdit?: boolean;
	/** Set when an edit is the version shown. `run` and `markdown` stay the generated log it came from. */
	edit?: WorklogEdit | null;
	/** What an editor opens with and Copy takes: the edit's text, else the generated log in plain draft style. */
	draftText?: string | null;
	/** A generated log newer than the chosen one. */
	newer?: WorklogNewerRun | null;
	versions?: WorklogVersionEntry[];
}

/** The answer to a save, a choice or a deletion. */
export interface WorklogWriteView extends WorklogDayView {
	/**
	 * The choice token the write's own transaction left, which the day's `choiceToken` may already have passed.
	 * Null for a deletion on a day nobody had chosen on.
	 */
	writtenToken: string | null;
}

export interface WorklogEdit {
	id: string;
	/** Numbered per generated log and never reused, so gaps are normal. */
	version: number;
	text: string;
	savedAt: string;
}

export interface WorklogNewerRun {
	runId: string;
	createdAt: string;
	removed: boolean;
}

export interface WorklogVersionEntry {
	runId: string;
	/** Null for the generated log itself. */
	editId: string | null;
	version: number | null;
	createdAt: string;
	inUse: boolean;
	/** The log may no longer be shown; its edits are not listed. */
	removed: boolean;
}

/** One version opened from the list: a generated log, or one of its edits. */
export interface WorklogVersionView {
	date: string;
	run: AnalysisRunResponse;
	markdown: string | null;
	edit: WorklogEdit | null;
	draftText: string | null;
	canEdit: boolean;
	choiceToken: string | null;
}
