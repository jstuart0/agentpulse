/**
 * Daily work log (AGEN-166) — dual-dialect. Two small tables beside the run store:
 * - `analysis_worklog_settings`: one row per subject (`user:<id>`, or `local` with auth off): on or off, and the
 *   local date it was most recently turned on (`enabled_on`, reset at each re-enable so a re-enable never
 *   backfills the off period). No FK to users: a row whose user is gone is pruned by retention.
 * - `analysis_worklog_zones`: the person's time zone history. The zone for a date is the row with the largest
 *   `effective_from` at or before it. Zones are stored resolved and checked with `isIanaZone` before a write.
 * Only `services/ai/analysis/worklog.ts` and `user-management.ts` write the settings table.
 *
 * Editing (migration "analysis_worklog_edits"), both cascading with the run they belong to:
 * - `analysis_worklog_edits`: one row per saved edit, never updated. A purge of the run deletes them.
 * - `analysis_worklog_standing`: the version a person chose for a date, with an opaque compare-and-swap token.
 *   `edit_id` null means the generated log; it has no FK because a purge deletes the edit and keeps this row.
 */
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
import { aiAnalysisRunsPg, aiAnalysisRunsSqlite } from "./ai-analysis.js";

export const ANALYSIS_WORKLOG_EDITS_RUN_VERSION_UNIQUE = "uq_analysis_worklog_edits_run_version";
export const ANALYSIS_WORKLOG_STANDING_RUN = "idx_analysis_worklog_standing_run";

export const analysisWorklogSettingsSqlite = sqliteTable("analysis_worklog_settings", {
	subject: text("subject").primaryKey(),
	userId: text("user_id"),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
	enabledOn: text("enabled_on"),
	updatedAt: text("updated_at").notNull(),
});

export const analysisWorklogSettingsPg = pgTable("analysis_worklog_settings", {
	subject: pgText("subject").primaryKey(),
	userId: pgText("user_id"),
	enabled: boolean("enabled").notNull().default(false),
	enabledOn: pgText("enabled_on"),
	updatedAt: pgText("updated_at").notNull(),
});

export const analysisWorklogZonesSqlite = sqliteTable(
	"analysis_worklog_zones",
	{
		subject: text("subject").notNull(),
		effectiveFrom: text("effective_from").notNull(),
		timezone: text("timezone").notNull(),
	},
	(t) => ({ pk: primaryKey({ columns: [t.subject, t.effectiveFrom] }) }),
);

export const analysisWorklogZonesPg = pgTable(
	"analysis_worklog_zones",
	{
		subject: pgText("subject").notNull(),
		effectiveFrom: pgText("effective_from").notNull(),
		timezone: pgText("timezone").notNull(),
	},
	(t) => ({ pk: pgPrimaryKey({ columns: [t.subject, t.effectiveFrom] }) }),
);

export const analysisWorklogEditsSqlite = sqliteTable(
	"analysis_worklog_edits",
	{
		id: text("id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => aiAnalysisRunsSqlite.id, { onDelete: "cascade" }),
		version: integer("version").notNull(),
		body: text("body").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => ({
		runVersionUniq: uniqueIndex(ANALYSIS_WORKLOG_EDITS_RUN_VERSION_UNIQUE).on(t.runId, t.version),
	}),
);

export const analysisWorklogEditsPg = pgTable(
	"analysis_worklog_edits",
	{
		id: pgText("id").primaryKey(),
		runId: pgText("run_id")
			.notNull()
			.references(() => aiAnalysisRunsPg.id, { onDelete: "cascade" }),
		version: pgInteger("version").notNull(),
		body: pgText("body").notNull(),
		createdAt: pgText("created_at").notNull(),
	},
	(t) => ({
		runVersionUniq: pgUniqueIndex(ANALYSIS_WORKLOG_EDITS_RUN_VERSION_UNIQUE).on(t.runId, t.version),
	}),
);

export const analysisWorklogStandingSqlite = sqliteTable(
	"analysis_worklog_standing",
	{
		subject: text("subject").notNull(),
		worklogDate: text("worklog_date").notNull(),
		runId: text("run_id")
			.notNull()
			.references(() => aiAnalysisRunsSqlite.id, { onDelete: "cascade" }),
		editId: text("edit_id"),
		token: text("token").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => ({
		pk: primaryKey({ columns: [t.subject, t.worklogDate] }),
		runIdx: index(ANALYSIS_WORKLOG_STANDING_RUN).on(t.runId),
	}),
);

export const analysisWorklogStandingPg = pgTable(
	"analysis_worklog_standing",
	{
		subject: pgText("subject").notNull(),
		worklogDate: pgText("worklog_date").notNull(),
		runId: pgText("run_id")
			.notNull()
			.references(() => aiAnalysisRunsPg.id, { onDelete: "cascade" }),
		editId: pgText("edit_id"),
		token: pgText("token").notNull(),
		updatedAt: pgText("updated_at").notNull(),
	},
	(t) => ({
		pk: pgPrimaryKey({ columns: [t.subject, t.worklogDate] }),
		runIdx: pgIndex(ANALYSIS_WORKLOG_STANDING_RUN).on(t.runId),
	}),
);
