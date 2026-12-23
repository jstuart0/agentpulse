CREATE TABLE "transcript_cursors" (
	"session_id" text PRIMARY KEY NOT NULL,
	"byte_offset" bigint DEFAULT 0 NOT NULL,
	"file_dev" text,
	"file_ino" text,
	"head_hash" text,
	"head_len" integer DEFAULT 0 NOT NULL,
	"skipping" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"reject_reason" text,
	"updated_at" text NOT NULL,
	CONSTRAINT "ck_transcript_cursors_state" CHECK ("transcript_cursors"."state" IN ('ok','excluded','rejected'))
);
--> statement-breakpoint
ALTER TABLE "transcript_cursors" ADD CONSTRAINT "transcript_cursors_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;