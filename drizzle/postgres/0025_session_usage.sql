CREATE TABLE "session_usage" (
	"session_id" text NOT NULL,
	"model" text NOT NULL,
	"run_key" text NOT NULL,
	"source" text NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_5m_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_1h_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"reasoning_tokens" bigint DEFAULT 0 NOT NULL,
	"context_tokens" bigint,
	"context_window" bigint,
	"est_cost_micro_usd" bigint,
	"cost_lower_bound" boolean DEFAULT false NOT NULL,
	"observed_at" text,
	"updated_at" text NOT NULL,
	CONSTRAINT "session_usage_session_id_model_run_key_pk" PRIMARY KEY("session_id","model","run_key")
);
--> statement-breakpoint
CREATE TABLE "session_usage_runs" (
	"session_id" text NOT NULL,
	"run_key" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "session_usage_runs_session_id_run_key_pk" PRIMARY KEY("session_id","run_key")
);
--> statement-breakpoint
ALTER TABLE "supervisors" ADD COLUMN "codex_rate_limits" text;--> statement-breakpoint
ALTER TABLE "session_usage" ADD CONSTRAINT "session_usage_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_usage_runs" ADD CONSTRAINT "session_usage_runs_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_session_usage_updated_at" ON "session_usage" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_session_usage_runs_created_at" ON "session_usage_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_managed_sessions_provider_thread_id" ON "managed_sessions" USING btree ("provider_thread_id");