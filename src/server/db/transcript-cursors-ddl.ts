/**
 * The legacy SQLite init's statements for transcript_cursors (migration 0023, AGEN-163). The table is born
 * with its cascade FK, so it is not in rebuildSessionChildFks. Same columns, constraint name and column
 * order as the Drizzle schema and the migration; legacy-init-parity.test.ts fails when they drift.
 */
export const TRANSCRIPT_CURSORS_DDL_SQLITE: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS transcript_cursors (
		session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
		byte_offset INTEGER NOT NULL DEFAULT 0,
		file_dev TEXT,
		file_ino TEXT,
		head_hash TEXT,
		head_len INTEGER NOT NULL DEFAULT 0,
		skipping INTEGER NOT NULL DEFAULT 0,
		state TEXT NOT NULL DEFAULT 'ok',
		reject_reason TEXT,
		updated_at TEXT NOT NULL,
		CONSTRAINT ck_transcript_cursors_state CHECK("transcript_cursors"."state" IN ('ok','excluded','rejected'))
	)`,
];
