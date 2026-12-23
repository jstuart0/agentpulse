CREATE TABLE `session_usage` (
	`session_id` text NOT NULL,
	`model` text NOT NULL,
	`run_key` text NOT NULL,
	`source` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_5m_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_1h_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`reasoning_tokens` integer DEFAULT 0 NOT NULL,
	`context_tokens` integer,
	`context_window` integer,
	`est_cost_micro_usd` integer,
	`cost_lower_bound` integer DEFAULT false NOT NULL,
	`observed_at` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `model`, `run_key`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_usage_updated_at` ON `session_usage` (`updated_at`);--> statement-breakpoint
CREATE TABLE `session_usage_runs` (
	`session_id` text NOT NULL,
	`run_key` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`session_id`, `run_key`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_usage_runs_created_at` ON `session_usage_runs` (`created_at`);--> statement-breakpoint
ALTER TABLE `supervisors` ADD `codex_rate_limits` text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_managed_sessions_provider_thread_id` ON `managed_sessions` (`provider_thread_id`);