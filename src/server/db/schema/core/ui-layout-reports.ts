/**
 * ui_layout_reports and ui_layout_counters — dual-dialect (UI usability campaign, AGEN-188).
 *
 * Which layout (Classic or Current) each reporting identity last used, and two counters, so the instance can
 * say how many people use each and how many chose Classic. Kept out of `settings` on purpose: `GET /settings`
 * returns every row of that table to a signed-in browser, and these identities must never be readable.
 *
 * `identity` is `users.id`, else the API key id, else `local` with auth off; it is stored only to make "one
 * identity, one row" true and to be pruned after 30 days. Nothing returns it: counts only leave the server.
 * `reported_at` is written with `toDbTimestamp` (never a database default) so the retention prune's
 * lexicographic compare matches event retention's. `ui_layout_counters` rows are `switched_to_classic` and
 * `refused_over_cap`. Only services/ui-layout-reports.ts names these tables (a guard test holds it).
 * `session_list` (`status` or `tree`, null for Classic and for a report that didn't say) is which arrangement of the
 * Current layout's session list the identity uses. The CHECKs are the same text in both migrations and the legacy SQLite init.
 */
import { sql } from "drizzle-orm";
import {
	check as pgCheck,
	index as pgIndex,
	integer as pgInteger,
	pgTable,
	text as pgText,
} from "drizzle-orm/pg-core";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const LAYOUT_CHECK = "ck_ui_layout_reports_layout";
const SESSION_LIST_CHECK = "ck_ui_layout_reports_session_list";
export const UI_LAYOUT_REPORTED_AT_INDEX = "idx_ui_layout_reports_reported_at";

export const uiLayoutReportsSqlite = sqliteTable(
	"ui_layout_reports",
	{
		identity: text("identity").primaryKey(),
		layout: text("layout").notNull(),
		reportedAt: text("reported_at").notNull(),
		sessionList: text("session_list"),
	},
	(t) => ({
		layoutCheck: check(LAYOUT_CHECK, sql`${t.layout} IN ('classic','current')`),
		sessionListCheck: check(SESSION_LIST_CHECK, sql`${t.sessionList} IN ('status','tree')`),
		reportedAtIdx: index(UI_LAYOUT_REPORTED_AT_INDEX).on(t.reportedAt),
	}),
);

export const uiLayoutReportsPg = pgTable(
	"ui_layout_reports",
	{
		identity: pgText("identity").primaryKey(),
		layout: pgText("layout").notNull(),
		reportedAt: pgText("reported_at").notNull(),
		sessionList: pgText("session_list"),
	},
	(t) => ({
		layoutCheck: pgCheck(LAYOUT_CHECK, sql`${t.layout} IN ('classic','current')`),
		sessionListCheck: pgCheck(SESSION_LIST_CHECK, sql`${t.sessionList} IN ('status','tree')`),
		reportedAtIdx: pgIndex(UI_LAYOUT_REPORTED_AT_INDEX).on(t.reportedAt),
	}),
);

export const uiLayoutCountersSqlite = sqliteTable("ui_layout_counters", {
	name: text("name").primaryKey(),
	count: integer("count").notNull().default(0),
});

export const uiLayoutCountersPg = pgTable("ui_layout_counters", {
	name: pgText("name").primaryKey(),
	count: pgInteger("count").notNull().default(0),
});
