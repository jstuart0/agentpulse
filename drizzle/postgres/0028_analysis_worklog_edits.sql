CREATE TABLE "analysis_worklog_edits" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analysis_worklog_standing" (
	"subject" text NOT NULL,
	"worklog_date" text NOT NULL,
	"run_id" text NOT NULL,
	"edit_id" text,
	"token" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "analysis_worklog_standing_subject_worklog_date_pk" PRIMARY KEY("subject","worklog_date")
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "last_edit_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analysis_worklog_edits" ADD CONSTRAINT "analysis_worklog_edits_run_id_ai_analysis_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."ai_analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_worklog_standing" ADD CONSTRAINT "analysis_worklog_standing_run_id_ai_analysis_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."ai_analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_analysis_worklog_edits_run_version" ON "analysis_worklog_edits" USING btree ("run_id","version");--> statement-breakpoint
CREATE INDEX "idx_analysis_worklog_standing_run" ON "analysis_worklog_standing" USING btree ("run_id");