/**
 * session_usage and session_usage_runs — dual-dialect (migration 0023, AGEN-164).
 *
 * session_usage: one row per (session_id, model, run_key) of token counters (normalized: input_tokens is
 * uncached input). session_usage_runs: receipts for additive reports, so a replay is a no-op. Only
 * services/session-usage.ts writes either table (session-usage-writers.guard.test.ts). Both are born with
 * their cascade FK, so neither is in rebuildSessionChildFks. Timestamps are ISO text from `toDbTimestamp`.
 */
import {
	bigint,
	boolean,
	index as pgIndex,
	primaryKey as pgPrimaryKey,
	pgTable,
	text as pgText,
} from "drizzle-orm/pg-core";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sessionsPg, sessionsSqlite } from "./sessions.js";

const UPDATED_AT = "idx_session_usage_updated_at";
const RUNS_CREATED_AT = "idx_session_usage_runs_created_at";

export const sessionUsageSqlite = sqliteTable(
	"session_usage",
	{
		sessionId: text("session_id")
			.notNull()
			.references(() => sessionsSqlite.sessionId, { onDelete: "cascade" }),
		model: text("model").notNull(),
		runKey: text("run_key").notNull(),
		source: text("source").notNull(),
		inputTokens: integer("input_tokens").notNull().default(0),
		cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
		cacheWrite5mTokens: integer("cache_write_5m_tokens").notNull().default(0),
		cacheWrite1hTokens: integer("cache_write_1h_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		reasoningTokens: integer("reasoning_tokens").notNull().default(0),
		contextTokens: integer("context_tokens"),
		contextWindow: integer("context_window"),
		estCostMicroUsd: integer("est_cost_micro_usd"),
		costLowerBound: integer("cost_lower_bound", { mode: "boolean" }).notNull().default(false),
		observedAt: text("observed_at"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => ({
		pk: primaryKey({ columns: [t.sessionId, t.model, t.runKey] }),
		updatedAtIdx: index(UPDATED_AT).on(t.updatedAt),
	}),
);

export const sessionUsagePg = pgTable(
	"session_usage",
	{
		sessionId: pgText("session_id")
			.notNull()
			.references(() => sessionsPg.sessionId, { onDelete: "cascade" }),
		model: pgText("model").notNull(),
		runKey: pgText("run_key").notNull(),
		source: pgText("source").notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
		cacheWrite5mTokens: bigint("cache_write_5m_tokens", { mode: "number" }).notNull().default(0),
		cacheWrite1hTokens: bigint("cache_write_1h_tokens", { mode: "number" }).notNull().default(0),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
		reasoningTokens: bigint("reasoning_tokens", { mode: "number" }).notNull().default(0),
		contextTokens: bigint("context_tokens", { mode: "number" }),
		contextWindow: bigint("context_window", { mode: "number" }),
		estCostMicroUsd: bigint("est_cost_micro_usd", { mode: "number" }),
		costLowerBound: boolean("cost_lower_bound").notNull().default(false),
		observedAt: pgText("observed_at"),
		updatedAt: pgText("updated_at").notNull(),
	},
	(t) => ({
		pk: pgPrimaryKey({ columns: [t.sessionId, t.model, t.runKey] }),
		updatedAtIdx: pgIndex(UPDATED_AT).on(t.updatedAt),
	}),
);

export const sessionUsageRunsSqlite = sqliteTable(
	"session_usage_runs",
	{
		sessionId: text("session_id")
			.notNull()
			.references(() => sessionsSqlite.sessionId, { onDelete: "cascade" }),
		runKey: text("run_key").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => ({
		pk: primaryKey({ columns: [t.sessionId, t.runKey] }),
		createdAtIdx: index(RUNS_CREATED_AT).on(t.createdAt),
	}),
);

export const sessionUsageRunsPg = pgTable(
	"session_usage_runs",
	{
		sessionId: pgText("session_id")
			.notNull()
			.references(() => sessionsPg.sessionId, { onDelete: "cascade" }),
		runKey: pgText("run_key").notNull(),
		createdAt: pgText("created_at").notNull(),
	},
	(t) => ({
		pk: pgPrimaryKey({ columns: [t.sessionId, t.runKey] }),
		createdAtIdx: pgIndex(RUNS_CREATED_AT).on(t.createdAt),
	}),
);
