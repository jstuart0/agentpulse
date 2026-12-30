CREATE TABLE "ui_layout_counters" (
	"name" text PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ui_layout_reports" (
	"identity" text PRIMARY KEY NOT NULL,
	"layout" text NOT NULL,
	"reported_at" text NOT NULL,
	"session_list" text,
	CONSTRAINT "ck_ui_layout_reports_layout" CHECK ("ui_layout_reports"."layout" IN ('classic','current')),
	CONSTRAINT "ck_ui_layout_reports_session_list" CHECK ("ui_layout_reports"."session_list" IN ('status','tree'))
);
--> statement-breakpoint
CREATE INDEX "idx_ui_layout_reports_reported_at" ON "ui_layout_reports" USING btree ("reported_at");