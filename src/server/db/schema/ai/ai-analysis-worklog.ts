/**
 * Daily work log (AGEN-166) — dual-dialect. Two small tables beside the run store:
 * - `analysis_worklog_settings`: one row per subject (`user:<id>`, or `local` with auth off): on or off, and the
 *   local date it was most recently turned on (`enabled_on`, reset at each re-enable so a re-enable never
 *   backfills the off period). No FK to users: a row whose user is gone is pruned by retention.
 * - `analysis_worklog_zones`: the person's time zone history. The zone for a date is the row with the largest
 *   `effective_from` at or before it. Zones are stored resolved and checked with `isIanaZone` before a write.
 * Only `services/ai/analysis/worklog.ts` and `user-management.ts` write the settings table.
 */
import { boolean, primaryKey as pgPrimaryKey, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
