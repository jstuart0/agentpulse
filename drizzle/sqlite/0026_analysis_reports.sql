CREATE TABLE `ai_analysis_quota` (
	`subject` text NOT NULL,
	`cap_date` text NOT NULL,
	`used` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`subject`, `cap_date`)
);
--> statement-breakpoint
CREATE TABLE `ai_analysis_run_sessions` (
	`run_id` text NOT NULL,
	`session_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`included` integer,
	`exclusion` text,
	PRIMARY KEY(`run_id`, `session_id`),
	FOREIGN KEY (`run_id`) REFERENCES `ai_analysis_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_run_sessions_session_id` ON `ai_analysis_run_sessions` (`session_id`);--> statement-breakpoint
CREATE TABLE `ai_analysis_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`requested_by_user_id` text,
	`requested_by_key_id` text,
	`subject` text NOT NULL,
	`cap_date` text NOT NULL,
	`active_subject` text,
	`spend_reserved` integer DEFAULT false NOT NULL,
	`quota_released` integer DEFAULT false NOT NULL,
	`time_from` text NOT NULL,
	`time_to` text NOT NULL,
	`lease_token` text,
	`lease_expires_at` text,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`last_error_code` text,
	`started_at` text,
	`completed_at` text,
	`prompt_version` text,
	`provider_kind` text,
	`provider_model` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`cost_cents` integer,
	`purged_reason` text,
	`purged_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`scope_sessions` text,
	`excluded_session_ids` text,
	`coverage` text,
	`report` text,
	`provenance` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_ai_analysis_runs_active_subject` ON `ai_analysis_runs` (`active_subject`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_status_lease` ON `ai_analysis_runs` (`status`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_created` ON `ai_analysis_runs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_analysis_runs_subject_created` ON `ai_analysis_runs` (`subject`,`created_at`);--> statement-breakpoint
CREATE TABLE `analysis_consents` (
	`session_id` text PRIMARY KEY NOT NULL,
	`granted_for_owner_id` text,
	`granted_by_user_id` text,
	`granted_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS trg_sessions_owner_change_drops_analysis_consent AFTER UPDATE OF owner_user_id ON sessions WHEN OLD.owner_user_id IS NOT NEW.owner_user_id BEGIN DELETE FROM analysis_consents WHERE session_id = NEW.session_id; END;
