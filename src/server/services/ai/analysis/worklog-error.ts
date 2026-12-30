/** The refusals of the work log service, shared by `worklog.ts` and `worklog-edits.ts` (which it imports). */
export type WorklogErrorCode =
	| "worklog_disabled"
	| "invalid_timezone"
	| "invalid_date"
	| "worklog_date_not_allowed"
	| "worklog_manual_limit"
	| "run_in_progress"
	| "daily_run_limit"
	| "busy"
	| "worklog_version_conflict"
	| "worklog_version_gone"
	| "worklog_version_not_found"
	| "worklog_text_too_long";

export class WorklogError extends Error {
	constructor(readonly code: WorklogErrorCode) {
		super(code);
	}
}
