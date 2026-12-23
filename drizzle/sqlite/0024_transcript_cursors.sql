CREATE TABLE `transcript_cursors` (
	`session_id` text PRIMARY KEY NOT NULL,
	`byte_offset` integer DEFAULT 0 NOT NULL,
	`file_dev` text,
	`file_ino` text,
	`head_hash` text,
	`head_len` integer DEFAULT 0 NOT NULL,
	`skipping` integer DEFAULT false NOT NULL,
	`state` text DEFAULT 'ok' NOT NULL,
	`reject_reason` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ck_transcript_cursors_state" CHECK("transcript_cursors"."state" IN ('ok','excluded','rejected'))
);
