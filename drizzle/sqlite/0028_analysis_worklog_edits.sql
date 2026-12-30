CREATE TABLE `analysis_worklog_edits` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`version` integer NOT NULL,
	`body` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `ai_analysis_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_analysis_worklog_edits_run_version` ON `analysis_worklog_edits` (`run_id`,`version`);--> statement-breakpoint
CREATE TABLE `analysis_worklog_standing` (
	`subject` text NOT NULL,
	`worklog_date` text NOT NULL,
	`run_id` text NOT NULL,
	`edit_id` text,
	`token` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`subject`, `worklog_date`),
	FOREIGN KEY (`run_id`) REFERENCES `ai_analysis_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_analysis_worklog_standing_run` ON `analysis_worklog_standing` (`run_id`);--> statement-breakpoint
ALTER TABLE `ai_analysis_runs` ADD `last_edit_version` integer DEFAULT 0 NOT NULL;