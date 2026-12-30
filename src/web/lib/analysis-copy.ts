import type {
	AnalysisErrorCode,
	AnalysisPurgeReason,
	AnalysisRefusalCode,
	AnalysisRunStatus,
	AnalysisSessionExclusion,
	AnalysisValidationOutcome,
	AnalysisVerification,
} from "../../shared/analysis-report.js";
/**
 * Every sentence of the analysis report page (AGEN-165). Each table is keyed by a code list from
 * `shared/analysis-report.ts`, and `analysis-copy.test.ts` holds each key set equal to its list, so a new code
 * can't ship without words. Text only: nothing here is markup, and the page renders it as React text.
 */
import type { WorklogDayState, WorklogRefusalCode } from "../../shared/analysis-worklog.js";

export const RUN_STATUS_LABEL: Record<AnalysisRunStatus, string> = {
	queued: "Waiting to start",
	running: "Running",
	succeeded: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

export const VERIFICATION_LABEL: Record<AnalysisVerification, string> = {
	agent_claimed: "Agent's claim only",
	record_verified: "Backed by the record",
	awaiting_acceptance: "Waiting on a person",
};

export const VALIDATION_OUTCOME_LABEL: Record<AnalysisValidationOutcome, string> = {
	passed: "Passed",
	failed: "Failed",
	unknown: "Result unknown",
};

export const EXCLUSION_LABEL: Record<AnalysisSessionExclusion, string> = {
	consent_missing: "Left out: consent was withdrawn or its owner changed.",
	not_readable: "Left out: you can no longer read this session.",
	deleted: "Left out: the session was deleted.",
	no_events: "Left out: nothing was recorded in this time range.",
};

export const PURGE_REASON_LABEL: Record<AnalysisPurgeReason, string> = {
	consent_withdrawn:
		"The report was removed because consent for one of its sessions was withdrawn.",
	consent_missing:
		"The report was removed because one of its sessions is no longer consented to or was deleted.",
	retention: "The report was removed after its retention period.",
};

/** What a failed run says; the code is the run's own, never a provider's text. */
export const RUN_ERROR_LABEL: Record<AnalysisErrorCode, string> = {
	ai_inactive: "AI was switched off or paused before the run could finish.",
	analysis_disabled: "Analysis reports were switched off in Labs.",
	no_provider: "No model provider is set up. Add one in Settings, then try again.",
	no_sessions: "None of the chosen sessions could be read for this run.",
	spend_cap_reached:
		"Today's AI spending limit was reached. Try again tomorrow or raise the limit.",
	analysis_spend_share_reached:
		"Analysis reports used their share of today's AI spending limit. Try again tomorrow.",
	provider_auth: "The model provider refused the saved key. Check it in Settings.",
	provider_rate_limit: "The model provider is limiting requests. Try again in a few minutes.",
	provider_timeout: "The model provider didn't answer in time. Try again.",
	provider_refused: "The model provider declined to answer.",
	provider_error: "The model provider returned an error. Try again.",
	output_truncated: "The answer was cut off. Try a shorter time range or fewer sessions.",
	parse_failed: "The answer couldn't be read. Try again.",
	interrupted: "The server restarted or stopped the run. Start it again.",
	internal_error: "Something went wrong on the server. Try again.",
	not_authorized: "You no longer have access to one of the sessions, so the run was stopped.",
	consent_missing: "Consent for one of the sessions was withdrawn, so the run was stopped.",
	consent_withdrawn: "Consent for one of the sessions was withdrawn, so the run was stopped.",
};

/** What each refusal of the routes says. */
export const REFUSAL_LABEL: Record<AnalysisRefusalCode, string> = {
	ai_disabled: "AI is switched off. An admin can turn it on in Settings.",
	ai_paused: "AI is paused by the kill switch.",
	analysis_disabled: "Analysis reports are off. An admin can turn them on in Settings, under Labs.",
	invalid_body: "That request wasn't valid. Check the sessions and the time range.",
	too_many_sessions: "Choose at most 8 sessions.",
	session_not_found: "One of the chosen sessions isn't available to you.",
	consent_missing:
		"Every chosen session needs its owner's consent. Open the session and turn on Include in analysis reports.",
	no_sessions: "Choose at least one session.",
	rate_limited: "Too many requests. Wait a moment and try again.",
	shutting_down: "The server is restarting. Try again in a moment.",
	spend_cap_reached: "Today's AI spending limit was reached.",
	analysis_spend_share_reached: "Analysis reports used their share of today's AI spending limit.",
	busy: "The server is busy. Try again in a moment.",
	human_required: "Only a signed-in person can read a report.",
	owner_changed: "The session changed owner while you were working. Try again.",
	not_owner: "Only the session's owner can do that.",
	run_not_found: "That report isn't available to you.",
	not_queued: "Only a run that hasn't started can be cancelled.",
	run_in_progress:
		"You already have a report or log running. Wait for it to finish, or cancel it if it hasn't started.",
	daily_run_limit: "You've reached today's limit of 20 reports. Try again tomorrow.",
	not_authorized: "You no longer have access to one of the sessions.",
	bad_origin: "This request came from another site and was refused.",
};

export const TOMBSTONE_LABEL = {
	hidden:
		"This report is hidden. A session in it is no longer consented to, was deleted, or isn't one you can read.",
	purged: "This report's content was removed.",
} as const;

export const PAGE = {
	title: "Analysis reports",
	intro:
		"Pick consented sessions and a time range. AgentPulse reads what they recorded and writes one report, checked against the record, of what was done, what was validated, and what's unfinished.",
	noCandidates:
		"No sessions are consented yet. Open a session and turn on Include in analysis reports.",
	pickHeading: "Sessions",
	windowHeading: "Time range",
	previewButton: "Preview coverage",
	startButton: "Start report",
	cancelButton: "Cancel run",
	readsNote:
		"AgentPulse reads up to 300 key events and 800 actions per session, newest first, from the session's newest 50,000 events.",
	windowBeyondScan:
		"This session has more recent activity than a report can scan, so the start of the range may not be covered.",
	capped: "More events than the preview counts.",
	notConsented: "Needs consent before it can be included.",
	noEvents: "Nothing recorded in this range.",
	runsHeading: "Your reports",
	noRuns: "No reports yet.",
	adminNote: "Admins can read every report, including ones other people started.",
	overviewHeading: "Overview",
	accomplishmentsHeading: "What was done",
	validationsHeading: "What was checked",
	unfinishedHeading: "Unfinished",
	decisionsHeading: "Decisions",
	coverageHeading: "Coverage",
	loadFailed: "Couldn't load. Try again.",
	retry: "Retry",
	loading: "Loading…",
	loadingRuns: "Loading your reports…",
	choose: "Choose at least one session.",
	previewFirst: "Preview the coverage first.",
	previewAgain: "Preview the coverage again: the choices changed.",
	reportReady: "Report ready.",
	reportFailed: "The report didn't finish.",
	started: "Report started.",
	selectedRun: "Selected",
	reportHeading: (count: number, from: string, to: string) =>
		`Report on ${count} ${count === 1 ? "session" : "sessions"}, ${from} to ${to}`,
	candidateLine: (agent: string, machine: string | null, lastActivity: string | null) =>
		[agent, machine, lastActivity ? `last active ${lastActivity}` : null]
			.filter((part) => part !== null)
			.join(" · "),
	coverageUsed: (keyEvents: number, actions: number) =>
		`${keyEvents} key ${keyEvents === 1 ? "event" : "events"}, ${actions} ${actions === 1 ? "action" : "actions"} read`,
	coverageTruncated:
		"Older activity in the range wasn't read: this session had more than a report reads.",
	startedAt: (when: string) => `Started ${when}.`,
	waitingToStart: "Waiting for its turn.",
	stopsBy: (minutes: number) =>
		`It stops by itself within about ${minutes} ${minutes === 1 ? "minute" : "minutes"} if the provider doesn't answer.`,
	cancelRefused: "Couldn't cancel this report.",
	removedLabel: "Removed",
	hiddenLabel: "Hidden",
} as const;

/** The short reason a removed report lists beside its row. */
export const PURGE_REASON_SHORT: Record<AnalysisPurgeReason, string> = {
	consent_withdrawn: "consent withdrawn",
	consent_missing: "a session is no longer consented",
	retention: "retention period passed",
};

/** The daily work log tab (AGEN-166). */
export const WORKLOG = {
	tabReports: "Reports",
	tabWorklog: "Work log",
	intro:
		"A short log of each day, written the next morning from the sessions you've included in analysis reports. It reads only sessions that had activity that day.",
	settingsHeading: "Daily log",
	enableLabel: "Keep a daily work log",
	zoneLabel: "Time zone",
	zoneHelp: "Your day runs from midnight to midnight in this zone.",
	zoneChangeWarning: "Changing your zone can skip or repeat up to a day of activity once.",
	saveButton: "Save",
	saved: "Saved.",
	pendingZone: (date: string, zone: string) => `From ${date} your days follow ${zone}.`,
	startsOn: (date: string) => `The log starts with ${date}. Earlier days are never filled in.`,
	daysHeading: "Days",
	noDays: "No days yet. The first log appears the morning after you turn this on.",
	dayHeading: (date: string) => `Log for ${date}`,
	generateButton: "Generate again",
	generateFirst: "Generate now",
	generating: "Generating…",
	copyButton: "Copy",
	copied: "Copied.",
	downloadButton: "Download",
	attemptsLeft: (used: number, limit: number) => `${used} of ${limit} requests used for this day.`,
	overCapHeading: "Not read for this log",
	overCapIntro: "These sessions had activity that day but a log reads at most 8.",
	mayHaveMore: "More sessions than this may have had activity.",
	onlyYesterday: "Only yesterday can be generated by hand.",
	loadFailed: "Couldn't load the work log. Try again.",
	generateMore: "Today's log isn't ready until the day is over.",
	loading: "Loading the work log…",
	loadingDays: "Loading days…",
	retry: "Retry",
	disabledReason: "Turn on the daily work log to generate a day.",
	aiUnavailableReason: "AI is paused or turned off, so a log can't be generated right now.",
	beforeStart: "This day is before the log was turned on, so it can't be generated.",
	dayZone: (zone: string) => `This day was cut at midnight in ${zone}.`,
	lastAttemptFailed: (reason: string) => `The last attempt didn't finish: ${reason}`,
	lastAttemptFailedNoReason: "The last attempt didn't finish.",
	invalidZone: "That isn't a time zone. Pick one from the list, like Europe/Berlin.",
	logReady: "Log ready.",
	logFailed: "The log didn't finish.",
	generateStarted: "Generating the log.",
	spendLine: (limit: number) =>
		`Each log and report uses a little of today's AI spending limit. You can ask for a day by hand up to ${limit} times.`,
	logHeading: (date: string) => `Work log for ${date}`,
	coverageSessions: (count: number) =>
		`${count} ${count === 1 ? "session" : "sessions"} had activity that day but ${count === 1 ? "wasn't" : "weren't"} read.`,
} as const;

export const WORKLOG_DAY_STATE_LABEL: Record<WorklogDayState, string> = {
	log: "Log ready",
	tombstone: "Hidden",
	no_sessions: "No sessions that day",
	pending: "Generating",
	failed: "Didn't finish",
	none: "No log for this day",
};

export const WORKLOG_DAY_BODY: Record<WorklogDayState, string> = {
	log: "",
	tombstone:
		"This log is hidden. A session in it is no longer consented to, was deleted, or isn't one you can read.",
	no_sessions: "No sessions that day.",
	pending: "The log is being written.",
	failed: "The log didn't finish.",
	none: "No log for this day.",
};

export const WORKLOG_REFUSAL_LABEL: Record<WorklogRefusalCode, string> = {
	worklog_date_not_allowed:
		"Only yesterday can be generated by hand, and only after the log was turned on.",
	worklog_manual_limit: "You've asked for this day 5 times. The scheduled run may still try.",
	worklog_disabled: "Turn on the daily work log first.",
	invalid_timezone: "That isn't a time zone. Pick one from the list, like Europe/Berlin.",
	invalid_date: "That date isn't valid.",
	invalid_body: "That request wasn't valid.",
	human_required: "Only a signed-in person can read or change a work log.",
	not_owner: "That log belongs to someone else.",
	run_in_progress:
		"A report or log of yours is already running. Wait for it to finish, then generate again.",
	daily_run_limit: "You've reached today's limit of 20 reports and logs. Try again tomorrow.",
	busy: "The server is busy. Try again in a moment.",
	ai_disabled: "AI is switched off. An admin can turn it on in Settings.",
	ai_paused: "AI is paused by the kill switch.",
	analysis_disabled: "Analysis reports are off. An admin can turn them on in Settings, under Labs.",
	rate_limited: "Too many requests. Wait a moment and try again.",
	shutting_down: "The server is restarting. Try again in a moment.",
	bad_origin: "This request came from another site and was refused.",
	worklog_version_conflict:
		"The versions of this log changed after you opened it, so nothing was changed.",
	worklog_version_gone: "This log was removed, so it can't be changed.",
	worklog_version_not_found: "That version no longer exists.",
	worklog_text_too_long: "That text is too long. The limit is 64,000 characters.",
};

/** Editing, versions and deleting an edit of a day's log. */
export const WORKLOG_EDIT = {
	edit: "Edit",
	editorLabel: (date: string) => `Your log for ${date}`,
	help: "Nothing is saved until you press Save. AgentPulse doesn't hide passwords or keys you type here. Your edits are deleted when the original log is.",
	helpAdmin: "An admin can read saved versions.",
	helpPasted:
		"Text you paste from another log is deleted with this one, not with the log it came from.",
	helpBroken:
		"Links and @ signs are broken up so agent text can't link or mention anyone. Fix any you need.",
	count: (used: number, max: number) =>
		`${used.toLocaleString("en")} of ${max.toLocaleString("en")} characters`,
	blank: "Write something before saving.",
	unchanged: "Nothing has changed yet.",
	save: "Save",
	saving: "Saving…",
	cancel: "Cancel",
	saved: "Saved. Your version is in use.",
	saveFailed: "The save didn't go through. Your text is still here. Try again.",
	conflict:
		"Another version was saved, chosen or deleted after you started. Your text is still here but isn't saved.",
	saveMine: "Save mine and use it",
	showOther: "Show the other version",
	hideOther: "Hide the other version",
	otherLabel: "The version in use now",
	discardMine: "Discard mine",
	removed: "This log was removed, so your text can't be saved. You can still copy it.",
	close: "Close",
	unsaved: "You have unsaved text",
	unsavedFrom: (from: string) => `You have unsaved text from the log made ${from}`,
	continueDraft: "Continue your unsaved text",
	discard: "Discard",
	replace: "Discard it and edit this version",
	discardTitle: "Discard your unsaved text?",
	discardBody: "This can't be undone.",
	keepText: "Keep my text",
	unsavedMark: "Unsaved changes",
	editedDay: "Log ready, edited",
	editedBanner: "Edited by you. AgentPulse hasn't checked this text.",
	notInUse: "This version isn't in use.",
	use: "Use this version",
	used: "That version is in use.",
	back: "Back to the one in use",
	versions: (count: number) => `Versions (${count})`,
	generated: "Generated",
	editedByYou: (version: number) => `Edited by you, edit ${version}`,
	editedFrom: (version: number, made: string) =>
		`Edited by you, edit ${version} of the log made ${made}`,
	savedWhen: (when: string) => `saved ${when}`,
	openedGenerated: (made: string) => `Generated log, made ${made}`,
	openedEdit: (version: number, saved: string) => `Edit ${version}, saved ${saved}`,
	openedEditFrom: (version: number, made: string, saved: string) =>
		`Edit ${version} of the log made ${made}, saved ${saved}`,
	inUse: "In use",
	removedEntry: "Removed",
	keeps: "Keeps your last 20 edits of each log.",
	deleteEdit: "Delete this edit",
	deleteTitle: "Delete this edit?",
	deleteInUse: "This edit is in use. The generated log it came from will be used instead.",
	deleteBody: "This can't be undone. Database backups may still hold it.",
	deleteDraft: "Your unsaved text from it stays on this page until you discard it.",
	deleteConfirm: "Delete edit",
	deletedInUse: "Edit deleted. The generated log is in use.",
	deleted: "Edit deleted.",
	alreadyGone: "That edit was already gone.",
	changed: "The versions changed. Check them and try again.",
	writeFailed: "That didn't go through. Try again.",
	newer: "A newer generated log is available.",
	newerGone: "A newer generated log is no longer available.",
	newReady: "A new log is ready.",
	useNew: "Use the new log",
	viewIt: "View it",
	staysInUse: "Your version stays in use. The new log is added to Versions.",
	chosenStaysInUse: "The version you chose stays in use. The new log is added to Versions.",
} as const;
