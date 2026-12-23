/**
 * transcript_cursors — dual-dialect (AGEN-163).
 *
 * Where the server's transcript sync stands in each session's transcript file: the byte offset past the last
 * complete line it read, the file's identity (dev/ino, stored as decimal text so a 64-bit inode survives), a
 * hash of the file's head (the thing that decides "this is a different file"), and a verdict. `state` is
 * `ok` (read it), `excluded` (a rule of this machine matched; sticky) or `rejected` (the path failed the
 * transcript judge; cleared when the roots change). Only services/transcript-sync.ts writes it.
 *
 * Born with its cascade FK on both dialects, so it is deliberately not in the legacy `rebuildSessionChildFks`
 * list (same as fork_tool_calls). `updated_at` is ISO text written by the service. The `state` CHECK is the
 * same text in the SQLite migration, the Postgres migration and the legacy init.
 */
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check as pgCheck,
	integer as pgInteger,
	pgTable,
	text as pgText,
} from "drizzle-orm/pg-core";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sessionsPg, sessionsSqlite } from "./sessions.js";

const STATE_CHECK = "ck_transcript_cursors_state";

export const transcriptCursorsSqlite = sqliteTable(
	"transcript_cursors",
	{
		sessionId: text("session_id")
			.primaryKey()
			.references(() => sessionsSqlite.sessionId, { onDelete: "cascade" }),
		byteOffset: integer("byte_offset").notNull().default(0),
		fileDev: text("file_dev"),
		fileIno: text("file_ino"),
		headHash: text("head_hash"),
		headLen: integer("head_len").notNull().default(0),
		skipping: integer("skipping", { mode: "boolean" }).notNull().default(false),
		state: text("state").notNull().default("ok"),
		rejectReason: text("reject_reason"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => ({
		stateCheck: check(STATE_CHECK, sql`${t.state} IN ('ok','excluded','rejected')`),
	}),
);

export const transcriptCursorsPg = pgTable(
	"transcript_cursors",
	{
		sessionId: pgText("session_id")
			.primaryKey()
			.references(() => sessionsPg.sessionId, { onDelete: "cascade" }),
		byteOffset: bigint("byte_offset", { mode: "number" }).notNull().default(0),
		fileDev: pgText("file_dev"),
		fileIno: pgText("file_ino"),
		headHash: pgText("head_hash"),
		headLen: pgInteger("head_len").notNull().default(0),
		skipping: boolean("skipping").notNull().default(false),
		state: pgText("state").notNull().default("ok"),
		rejectReason: pgText("reject_reason"),
		updatedAt: pgText("updated_at").notNull(),
	},
	(t) => ({
		stateCheck: pgCheck(STATE_CHECK, sql`${t.state} IN ('ok','excluded','rejected')`),
	}),
);
