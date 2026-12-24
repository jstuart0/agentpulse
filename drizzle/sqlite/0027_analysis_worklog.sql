CREATE TABLE `analysis_worklog_settings` (
	`subject` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`enabled` integer DEFAULT false NOT NULL,
	`enabled_on` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `analysis_worklog_zones` (
	`subject` text NOT NULL,
	`effective_from` text NOT NULL,
	`timezone` text NOT NULL,
	PRIMARY KEY(`subject`, `effective_from`)
);
--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `kind` text DEFAULT 'report' NOT NULL;--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `worklog_date` text;--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `worklog_timezone` text;--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `no_sessions` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `schedule_key` text;--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `priority` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_ai_analysis_runs_schedule_key` ON `ai_analysis_runs` (`schedule_key`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_worklog` ON `ai_analysis_runs` (`kind`,`subject`,`worklog_date`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_updated` ON `ai_analysis_runs` (`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_subject_cap_date` ON `ai_analysis_runs` (`subject`,`cap_date`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_unpurged` ON `ai_analysis_runs` (`created_at`,`id`) WHERE "ai_analysis_runs"."purged_at" IS NULL;
