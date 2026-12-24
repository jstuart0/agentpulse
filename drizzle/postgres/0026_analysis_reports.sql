CREATE TABLE "ai_analysis_quota" (
	"subject" text NOT NULL,
	"cap_date" text NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_analysis_quota_subject_cap_date_pk" PRIMARY KEY("subject","cap_date")
);
--> statement-breakpoint
CREATE TABLE "ai_analysis_run_sessions" (
	"run_id" text NOT NULL,
	"session_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"included" boolean,
	"exclusion" text,
	CONSTRAINT "ai_analysis_run_sessions_run_id_session_id_pk" PRIMARY KEY("run_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "ai_analysis_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"requested_by_user_id" text,
	"requested_by_key_id" text,
	"subject" text NOT NULL,
	"cap_date" text NOT NULL,
	"active_subject" text,
	"spend_reserved" boolean DEFAULT false NOT NULL,
	"quota_released" boolean DEFAULT false NOT NULL,
	"time_from" text NOT NULL,
	"time_to" text NOT NULL,
	"lease_token" text,
	"lease_expires_at" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"started_at" text,
	"completed_at" text,
	"prompt_version" text,
	"provider_kind" text,
	"provider_model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_cents" integer,
	"purged_reason" text,
	"purged_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"scope_sessions" json,
	"excluded_session_ids" json,
	"coverage" json,
	"report" json,
	"provenance" json
);
--> statement-breakpoint
CREATE TABLE "analysis_consents" (
	"session_id" text PRIMARY KEY NOT NULL,
	"granted_for_owner_id" text,
	"granted_by_user_id" text,
	"granted_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_run_sessions" ADD CONSTRAINT "ai_analysis_run_sessions_run_id_ai_analysis_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."ai_analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_consents" ADD CONSTRAINT "analysis_consents_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_run_sessions_session_id" ON "ai_analysis_run_sessions" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_analysis_runs_active_subject" ON "ai_analysis_runs" USING btree ("active_subject");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_status_lease" ON "ai_analysis_runs" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_created" ON "ai_analysis_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_runs_subject_created" ON "ai_analysis_runs" USING btree ("subject","created_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION analysis_consent_drop_on_owner_change() RETURNS trigger AS $$
BEGIN
	DELETE FROM analysis_consents WHERE session_id = NEW.session_id;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_sessions_owner_change_drops_analysis_consent ON sessions;
--> statement-breakpoint
CREATE TRIGGER trg_sessions_owner_change_drops_analysis_consent AFTER UPDATE OF owner_user_id ON sessions FOR EACH ROW WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id) EXECUTE FUNCTION analysis_consent_drop_on_owner_change();
