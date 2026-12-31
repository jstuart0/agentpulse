/**
 * The legacy SQLite init's statements for ui_layout_reports and ui_layout_counters (migration 0029, UI usability
 * campaign). Neither table references another, so neither is in rebuildSessionChildFks. Same columns, constraint
 * and index names and column order as the Drizzle schema and the migration; legacy-init-parity.test.ts fails
 * when they drift.
 */
export const UI_LAYOUT_DDL_SQLITE: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS ui_layout_counters (
		name TEXT PRIMARY KEY NOT NULL,
		count INTEGER DEFAULT 0 NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS ui_layout_reports (
		identity TEXT PRIMARY KEY NOT NULL,
		layout TEXT NOT NULL,
		reported_at TEXT NOT NULL,
		session_list TEXT,
		CONSTRAINT ck_ui_layout_reports_layout CHECK("ui_layout_reports"."layout" IN ('classic','current')),
		CONSTRAINT ck_ui_layout_reports_session_list CHECK("ui_layout_reports"."session_list" IN ('status','tree'))
	)`,
	"CREATE INDEX IF NOT EXISTS idx_ui_layout_reports_reported_at ON ui_layout_reports(reported_at)",
];
