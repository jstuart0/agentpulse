/**
 * Analysis-report shared contract (AGEN-165): a checked, evidence-cited work report over up to 8 consented
 * sessions, possibly on several machines. Based on work by ChenLiangzai97 in their fork (AGEN-70).
 *
 * Zod-free by the shared-layer rule: the only runtime schema is the server's output parser. Every timestamp on
 * the wire is an ISO-8601 Z instant; costs are whole cents.
 */

export const ANALYSIS_SCHEMA_VERSION = 1;
export const ANALYSIS_PROMPT_VERSION = "1";

/** More sessions than this is a request-body refusal, not a silent drop. */
export const ANALYSIS_MAX_SESSIONS = 8;

/** The text a string the safety check flagged is replaced with. */
export const ANALYSIS_HELD_BACK_TEXT = "Held back: this text matched a safety check.";

/**
 * What the report keeps separate: what an agent merely claimed, what the recorded evidence shows (an observed
 * edit or a passing validation), and what is still waiting on a human.
 */
export const ANALYSIS_VERIFICATION_STATUSES = [
	"agent_claimed",
	"record_verified",
	"awaiting_acceptance",
] as const;
export type AnalysisVerification = (typeof ANALYSIS_VERIFICATION_STATUSES)[number];

export const ANALYSIS_VALIDATION_OUTCOMES = ["passed", "failed", "unknown"] as const;
export type AnalysisValidationOutcome = (typeof ANALYSIS_VALIDATION_OUTCOMES)[number];

/**
 * A model citation. Composite id `S<n>E<eventRowId>`: `n` is the session's ordinal in the run's frozen scope,
 * the event id is the events row the ledger line came from. An id the run never offered is dropped before the
 * report is stored, so a stored id always resolves to evidence.
 */
export type AnalysisEvidenceId = string;

export interface AnalysisItem {
	summary: string;
	detail?: string;
	evidence: AnalysisEvidenceId[];
}

export interface AnalysisAccomplishment extends AnalysisItem {
	verification: AnalysisVerification;
}

export interface AnalysisValidation extends AnalysisItem {
	outcome: AnalysisValidationOutcome;
}

export interface AnalysisReport {
	overview: string;
	accomplishments: AnalysisAccomplishment[];
	validations: AnalysisValidation[];
	unfinished: AnalysisItem[];
	decisions: AnalysisItem[];
}

/** The parsed model output before verification: same shape, different discipline. */
export type AnalysisDraft = AnalysisReport;

/** Frozen at creation: the sessions a run may read, never widened later. `machine` is display only. */
export interface AnalysisScopeSession {
	sessionId: string;
	ordinal: number;
	label: string;
	agentType: string;
	machine: string | null;
	projectId: string | null;
}

export const ANALYSIS_SESSION_EXCLUSIONS = [
	"consent_missing",
	"not_readable",
	"deleted",
	"no_events",
] as const;
export type AnalysisSessionExclusion = (typeof ANALYSIS_SESSION_EXCLUSIONS)[number];

export interface AnalysisCoverageSession {
	sessionId: string;
	ordinal: number;
	label: string;
	agentType: string;
	machine: string | null;
	included: boolean;
	exclusion: AnalysisSessionExclusion | null;
	/** Key events and actions actually used, inside the window. */
	keyEventsUsed: number;
	actionsUsed: number;
	/** The loader's caps or its 50,000-event scan ended the walk before the window's start. */
	truncated: boolean;
	firstEventAt: string | null;
	lastEventAt: string | null;
}

export interface AnalysisCoverage {
	requestedFrom: string;
	requestedTo: string;
	sessions: AnalysisCoverageSession[];
}

export interface AnalysisProvenance {
	schemaVersion: number;
	promptVersion: string;
	provider: { kind: string; model: string };
	inputTokens: number;
	outputTokens: number;
	costCents: number;
	calls: number;
	/** Tripwire reason codes found in the stored report text, de-duplicated. */
	suspectReasons: string[];
}

export const ANALYSIS_RUN_STATUSES = [
	"queued",
	"running",
	"succeeded",
	"failed",
	"cancelled",
] as const;
export type AnalysisRunStatus = (typeof ANALYSIS_RUN_STATUSES)[number];

/** `last_error_code` values (a run's own outcome) plus the refusal codes of the routes. */
export const ANALYSIS_ERROR_CODES = [
	"ai_inactive",
	"analysis_disabled",
	"no_provider",
	"no_sessions",
	"spend_cap_reached",
	"analysis_spend_share_reached",
	"provider_auth",
	"provider_rate_limit",
	"provider_timeout",
	"provider_refused",
	"provider_error",
	"output_truncated",
	"parse_failed",
	"interrupted",
	"internal_error",
	"not_authorized",
	"consent_missing",
	"consent_withdrawn",
] as const;
export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];

/** Why a run's report was removed. */
export const ANALYSIS_PURGE_REASONS = [
	"consent_withdrawn",
	"consent_missing",
	"retention",
] as const;
export type AnalysisPurgeReason = (typeof ANALYSIS_PURGE_REASONS)[number];

/** The run as its requester (or an admin) may read it. */
export interface AnalysisRunView {
	kind: "run";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	requestedByUserId: string | null;
	mine: boolean;
	timeFrom: string;
	timeTo: string;
	attemptCount: number;
	/** The configured limit after which a run the provider never answers ends by itself; absent from an older server. */
	stopsAfterSeconds?: number;
	errorCode: AnalysisErrorCode | string | null;
	scope: AnalysisScopeSession[];
	excludedSessionIds: string[];
	coverage: AnalysisCoverage | null;
	report: AnalysisReport | null;
	provenance: AnalysisProvenance | null;
}

/** A list row: no report, provenance or coverage body, no scope text. */
export interface AnalysisRunListItem {
	kind: "run";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	completedAt: string | null;
	requestedByUserId: string | null;
	mine: boolean;
	timeFrom: string;
	timeTo: string;
	errorCode: AnalysisErrorCode | string | null;
	sessionCount: number;
	/** Work log (AGEN-166); a report's `worklogDate` is null. Named `runKind` because `kind` is the union tag. */
	runKind?: "report" | "worklog";
	worklogDate?: string | null;
	noSessions?: boolean;
}

/** What a hidden or purged run shows on every surface: no scope, no names, no machines, no text. */
export interface AnalysisRunTombstone {
	kind: "tombstone";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	completedAt: string | null;
	mine: boolean;
	state: "hidden" | "purged";
	purgedReason: AnalysisPurgeReason | null;
}

/** `view=meta`: counts and codes by session id, never text, names or machines. */
export interface AnalysisRunMeta {
	kind: "meta";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	timeFrom: string;
	timeTo: string;
	errorCode: AnalysisErrorCode | string | null;
	costCents: number | null;
	runKind?: "report" | "worklog";
	worklogDate?: string | null;
	noSessions?: boolean;
	sessions: Array<{
		sessionId: string;
		included: boolean | null;
		exclusion: AnalysisSessionExclusion | null;
		keyEventsUsed: number | null;
		actionsUsed: number | null;
	}>;
}

export type AnalysisRunResponse = AnalysisRunView | AnalysisRunTombstone;
export type AnalysisRunListEntry = AnalysisRunListItem | AnalysisRunTombstone;

/** Refusal codes of the analysis routes. */
export const ANALYSIS_REFUSAL_CODES = [
	"ai_disabled",
	"ai_paused",
	"analysis_disabled",
	"invalid_body",
	"too_many_sessions",
	"session_not_found",
	"consent_missing",
	"no_sessions",
	"rate_limited",
	"shutting_down",
	"spend_cap_reached",
	"analysis_spend_share_reached",
	"busy",
	"human_required",
	"owner_changed",
	"not_owner",
	"run_not_found",
	"not_queued",
	"run_in_progress",
	"daily_run_limit",
	"not_authorized",
	"bad_origin",
] as const;
export type AnalysisRefusalCode = (typeof ANALYSIS_REFUSAL_CODES)[number];

export interface AnalysisRefusalBody {
	error: AnalysisRefusalCode;
	sessionIds?: string[];
	retryAfterSeconds?: number;
}

/** POST /ai/analysis/preview: coverage facts before any model call. */
export interface AnalysisPreviewSession {
	sessionId: string;
	label: string;
	agentType: string;
	machine: string | null;
	consented: boolean;
	/** Events inside the window, capped; see `eventsInRangeCapped`. */
	eventsInRange: number;
	eventsInRangeCapped: boolean;
	/** The session has more than the loader's scan of events at or after the window's start. */
	windowBeyondScan: boolean;
	firstEventAt: string | null;
	lastEventAt: string | null;
}

export interface AnalysisPreview {
	from: string;
	to: string;
	sessions: AnalysisPreviewSession[];
	/** What execution reads, so the page can say it plainly. */
	reads: { keyEventsPerSession: number; actionsPerSession: number; scanEvents: number };
}

/** A consented session a person can pick. */
export interface AnalysisCandidateSession {
	sessionId: string;
	label: string;
	agentType: string;
	machine: string | null;
	lastActivityAt: string | null;
	grantedAt: string;
}

/** GET /sessions/:id/analysis-consent. */
export interface AnalysisConsentState {
	/** Finished reports that include the session; turning consent off deletes them. 0 when not consented. */
	affectedReports: number;
	consented: boolean;
	valid: boolean;
	grantedAt: string | null;
	grantedByUserId: string | null;
}
