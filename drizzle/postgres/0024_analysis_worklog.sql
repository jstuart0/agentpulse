CREATE TABLE "analysis_worklog_settings" (
	"subject" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"enabled_on" text,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analysis_worklog_zones" (
	"subject" text NOT NULL,
	"effective_from" text NOT NULL,
	"timezone" text NOT NULL,
	CONSTRAINT "analysis_worklog_zones_subject_effective_from_pk" PRIMARY KEY("subject","effective_from")
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "kind" text DEFAULT 'report' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "worklog_date" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "worklog_timezone" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "no_sessions" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "schedule_key" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD COLUMN "priority" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_analysis_runs_schedule_key" ON "ai_analysis_runs" USING btree ("schedule_key");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_worklog" ON "ai_analysis_runs" USING btree ("kind","subject","worklog_date");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_updated" ON "ai_analysis_runs" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_subject_cap_date" ON "ai_analysis_runs" USING btree ("subject","cap_date");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_unpurged" ON "ai_analysis_runs" USING btree ("created_at","id") WHERE "ai_analysis_runs"."purged_at" IS NULL;
