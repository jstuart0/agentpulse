/**
 * Cross-session analysis reports (AGEN-165) — dual-dialect.
 *
 * Four tables:
 * - `analysis_consents`: one row per session whose owner agreed to analysis. Cascade FK, declared inline on both
 *   dialects. Only services/ai/analysis/consent.ts names it (consent-readers.guard.test.ts). An AFTER UPDATE OF
 *   owner_user_id trigger on `sessions` (hand-written in the migration, the legacy init and analysis-ddl.ts) deletes
 *   the row when a session's owner changes, so a consent is never valid for someone else's work.
 * - `ai_analysis_quota`: reports started per subject per cap-day (the durable daily limit).
 * - `ai_analysis_runs`: one report run. `active_subject` is unique and nullable: it is the one-active-run slot.
 *   Column order is load-bearing: small columns first, JSON last, so scans of the small columns don't walk overflow.
 * - `ai_analysis_run_sessions`: the sessions a run names. `session_id` carries no FK on purpose: a deleted
 *   session leaves its link row so the run can be recognised as hidden and purged.
 *
 * Timestamps are millisecond ISO text written by the service, never a database default, so retention's text
 * compare is the same on both dialects.
 */
import { sql } from "drizzle-orm";
import {
	boolean,
	index as pgIndex,
	integer as pgInteger,
	primaryKey as pgPrimaryKey,
	pgTable,
	text as pgText,
	uniqueIndex as pgUniqueIndex,
} from "drizzle-orm/pg-core";
import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type {
	AnalysisCoverage,
	AnalysisProvenance,
	AnalysisReport,
	AnalysisScopeSession,
} from "../../../../shared/analysis-report.js";
import { sessionsPg, sessionsSqlite } from "../core/sessions.js";
import { jsonColumn } from "../factory.js";

export const ANALYSIS_ACTIVE_SUBJECT_UNIQUE = "uq_ai_analysis_runs_active_subject";
export const ANALYSIS_RUNS_STATUS_LEASE = "idx_ai_analysis_runs_status_lease";
export const ANALYSIS_RUNS_CREATED = "idx_ai_analysis_runs_created";
export const ANALYSIS_RUNS_SUBJECT_CREATED = "idx_ai_analysis_runs_subject_created";
export const ANALYSIS_RUNS_SCHEDULE_KEY_UNIQUE = "uq_ai_analysis_runs_schedule_key";
export const ANALYSIS_RUNS_WORKLOG = "idx_ai_analysis_runs_worklog";
export const ANALYSIS_RUNS_UPDATED = "idx_ai_analysis_runs_updated";
export const ANALYSIS_RUNS_SUBJECT_CAP_DATE = "idx_ai_analysis_runs_subject_cap_date";
export const ANALYSIS_RUNS_UNPURGED = "idx_ai_analysis_runs_unpurged";
export const ANALYSIS_RUN_SESSIONS_SESSION = "idx_ai_analysis_run_sessions_session_id";

// ── analysis_consents ───────────────────────────────────────────────────────

export const analysisConsentsSqlite = sqliteTable("analysis_consents", {
	sessionId: text("session_id")
		.primaryKey()
		.references(() => sessionsSqlite.sessionId, { onDelete: "cascade" }),
	grantedForOwnerId: text("granted_for_owner_id"),
	grantedByUserId: text("granted_by_user_id"),
	grantedAt: text("granted_at").notNull(),
});

export const analysisConsentsPg = pgTable("analysis_consents", {
	sessionId: pgText("session_id")
		.primaryKey()
		.references(() => sessionsPg.sessionId, { onDelete: "cascade" }),
	grantedForOwnerId: pgText("granted_for_owner_id"),
	grantedByUserId: pgText("granted_by_user_id"),
	grantedAt: pgText("granted_at").notNull(),
});

// ── ai_analysis_quota ───────────────────────────────────────────────────────

export const aiAnalysisQuotaSqlite = sqliteTable(
	"ai_analysis_quota",
	{
		subject: text("subject").notNull(),
		capDate: text("cap_date").notNull(),
		used: integer("used").notNull().default(0),
	},
	(t) => ({ pk: primaryKey({ columns: [t.subject, t.capDate] }) }),
);

export const aiAnalysisQuotaPg = pgTable(
	"ai_analysis_quota",
	{
		subject: pgText("subject").notNull(),
		capDate: pgText("cap_date").notNull(),
		used: pgInteger("used").notNull().default(0),
	},
	(t) => ({ pk: pgPrimaryKey({ columns: [t.subject, t.capDate] }) }),
);

// ── ai_analysis_runs ────────────────────────────────────────────────────────

export const aiAnalysisRunsSqlite = sqliteTable(
	"ai_analysis_runs",
	{
		id: text("id").primaryKey(),
		status: text("status").notNull().default("queued"),
		requestedByUserId: text("requested_by_user_id"),
		requestedByKeyId: text("requested_by_key_id"),
		subject: text("subject").notNull(),
		capDate: text("cap_date").notNull(),
		activeSubject: text("active_subject"),
		spendReserved: integer("spend_reserved", { mode: "boolean" }).notNull().default(false),
		quotaReleased: integer("quota_released", { mode: "boolean" }).notNull().default(false),
		timeFrom: text("time_from").notNull(),
		timeTo: text("time_to").notNull(),
		leaseToken: text("lease_token"),
		leaseExpiresAt: text("lease_expires_at"),
		attemptCount: integer("attempt_count").notNull().default(0),
		lastErrorCode: text("last_error_code"),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		promptVersion: text("prompt_version"),
		providerKind: text("provider_kind"),
		providerModel: text("provider_model"),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
		costCents: integer("cost_cents"),
		purgedReason: text("purged_reason"),
		purgedAt: text("purged_at"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		scopeSessions: text("scope_sessions", { mode: "json" }).$type<AnalysisScopeSession[]>(),
		excludedSessionIds: text("excluded_session_ids", { mode: "json" }).$type<string[]>(),
		coverage: text("coverage", { mode: "json" }).$type<AnalysisCoverage>(),
		report: text("report", { mode: "json" }).$type<AnalysisReport>(),
		provenance: text("provenance", { mode: "json" }).$type<AnalysisProvenance>(),
		// Work log (AGEN-166, migration "analysis_worklog"): added by ALTER, so they sit after the JSON columns.
		kind: text("kind").notNull().default("report"),
		worklogDate: text("worklog_date"),
		worklogTimezone: text("worklog_timezone"),
		noSessions: integer("no_sessions", { mode: "boolean" }).notNull().default(false),
		scheduleKey: text("schedule_key"),
		priority: integer("priority").notNull().default(1),
		// Highest work-log edit version ever given out for this run (migration "analysis_worklog_edits").
		lastEditVersion: integer("last_edit_version").notNull().default(0),
	},
	(t) => ({
		activeSubjectUniq: uniqueIndex(ANALYSIS_ACTIVE_SUBJECT_UNIQUE).on(t.activeSubject),
		scheduleKeyUniq: uniqueIndex(ANALYSIS_RUNS_SCHEDULE_KEY_UNIQUE).on(t.scheduleKey),
		worklogIdx: index(ANALYSIS_RUNS_WORKLOG).on(t.kind, t.subject, t.worklogDate),
		updatedIdx: index(ANALYSIS_RUNS_UPDATED).on(t.updatedAt),
		subjectCapDateIdx: index(ANALYSIS_RUNS_SUBJECT_CAP_DATE).on(t.subject, t.capDate),
		unpurgedIdx: index(ANALYSIS_RUNS_UNPURGED)
			.on(t.createdAt, t.id)
			.where(sql`${t.purgedAt} IS NULL`),
		statusLeaseIdx: index(ANALYSIS_RUNS_STATUS_LEASE).on(t.status, t.leaseExpiresAt),
		createdIdx: index(ANALYSIS_RUNS_CREATED).on(t.createdAt),
		subjectCreatedIdx: index(ANALYSIS_RUNS_SUBJECT_CREATED).on(t.subject, t.createdAt),
	}),
);

export const aiAnalysisRunsPg = pgTable(
	"ai_analysis_runs",
	{
		id: pgText("id").primaryKey(),
		status: pgText("status").notNull().default("queued"),
		requestedByUserId: pgText("requested_by_user_id"),
		requestedByKeyId: pgText("requested_by_key_id"),
		subject: pgText("subject").notNull(),
		capDate: pgText("cap_date").notNull(),
		activeSubject: pgText("active_subject"),
		spendReserved: boolean("spend_reserved").notNull().default(false),
		quotaReleased: boolean("quota_released").notNull().default(false),
		timeFrom: pgText("time_from").notNull(),
		timeTo: pgText("time_to").notNull(),
		leaseToken: pgText("lease_token"),
		leaseExpiresAt: pgText("lease_expires_at"),
		attemptCount: pgInteger("attempt_count").notNull().default(0),
		lastErrorCode: pgText("last_error_code"),
		startedAt: pgText("started_at"),
		completedAt: pgText("completed_at"),
		promptVersion: pgText("prompt_version"),
		providerKind: pgText("provider_kind"),
		providerModel: pgText("provider_model"),
		inputTokens: pgInteger("input_tokens"),
		outputTokens: pgInteger("output_tokens"),
		costCents: pgInteger("cost_cents"),
		purgedReason: pgText("purged_reason"),
		purgedAt: pgText("purged_at"),
		createdAt: pgText("created_at").notNull(),
		updatedAt: pgText("updated_at").notNull(),
		scopeSessions: jsonColumn<AnalysisScopeSession[]>("postgres", "scope_sessions"),
		excludedSessionIds: jsonColumn<string[]>("postgres", "excluded_session_ids"),
		coverage: jsonColumn<AnalysisCoverage>("postgres", "coverage"),
		report: jsonColumn<AnalysisReport>("postgres", "report"),
		provenance: jsonColumn<AnalysisProvenance>("postgres", "provenance"),
		kind: pgText("kind").notNull().default("report"),
		worklogDate: pgText("worklog_date"),
		worklogTimezone: pgText("worklog_timezone"),
		noSessions: boolean("no_sessions").notNull().default(false),
		scheduleKey: pgText("schedule_key"),
		priority: pgInteger("priority").notNull().default(1),
		lastEditVersion: pgInteger("last_edit_version").notNull().default(0),
	},
	(t) => ({
		activeSubjectUniq: pgUniqueIndex(ANALYSIS_ACTIVE_SUBJECT_UNIQUE).on(t.activeSubject),
		scheduleKeyUniq: pgUniqueIndex(ANALYSIS_RUNS_SCHEDULE_KEY_UNIQUE).on(t.scheduleKey),
		worklogIdx: pgIndex(ANALYSIS_RUNS_WORKLOG).on(t.kind, t.subject, t.worklogDate),
		updatedIdx: pgIndex(ANALYSIS_RUNS_UPDATED).on(t.updatedAt),
		subjectCapDateIdx: pgIndex(ANALYSIS_RUNS_SUBJECT_CAP_DATE).on(t.subject, t.capDate),
		unpurgedIdx: pgIndex(ANALYSIS_RUNS_UNPURGED)
			.on(t.createdAt, t.id)
			.where(sql`${t.purgedAt} IS NULL`),
		statusLeaseIdx: pgIndex(ANALYSIS_RUNS_STATUS_LEASE).on(t.status, t.leaseExpiresAt),
		createdIdx: pgIndex(ANALYSIS_RUNS_CREATED).on(t.createdAt),
		subjectCreatedIdx: pgIndex(ANALYSIS_RUNS_SUBJECT_CREATED).on(t.subject, t.createdAt),
	}),
);

// ── ai_analysis_run_sessions ────────────────────────────────────────────────

export const aiAnalysisRunSessionsSqlite = sqliteTable(
	"ai_analysis_run_sessions",
	{
		runId: text("run_id")
			.notNull()
			.references(() => aiAnalysisRunsSqlite.id, { onDelete: "cascade" }),
		sessionId: text("session_id").notNull(),
		ordinal: integer("ordinal").notNull(),
		included: integer("included", { mode: "boolean" }),
		exclusion: text("exclusion"),
	},
	(t) => ({
		pk: primaryKey({ columns: [t.runId, t.sessionId] }),
		sessionIdx: index(ANALYSIS_RUN_SESSIONS_SESSION).on(t.sessionId),
	}),
);

export const aiAnalysisRunSessionsPg = pgTable(
	"ai_analysis_run_sessions",
	{
		runId: pgText("run_id")
			.notNull()
			.references(() => aiAnalysisRunsPg.id, { onDelete: "cascade" }),
		sessionId: pgText("session_id").notNull(),
		ordinal: pgInteger("ordinal").notNull(),
		included: boolean("included"),
		exclusion: pgText("exclusion"),
	},
	(t) => ({
		pk: pgPrimaryKey({ columns: [t.runId, t.sessionId] }),
		sessionIdx: pgIndex(ANALYSIS_RUN_SESSIONS_SESSION).on(t.sessionId),
	}),
);
