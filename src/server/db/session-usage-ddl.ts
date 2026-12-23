/**
 * The legacy SQLite init's statements for session_usage and session_usage_runs plus the managed_sessions
 * provider-thread index (migration 0023, AGEN-164). Both tables are born with their cascade FK, so neither
 * is in rebuildSessionChildFks. Same columns, index names and column order as the Drizzle schema and the
 * migration; legacy-init-parity.test.ts fails when they drift.
 */
export const SESSION_USAGE_DDL_SQLITE: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS session_usage (
		session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
		model TEXT NOT NULL,
		run_key TEXT NOT NULL,
		source TEXT NOT NULL,
		input_tokens INTEGER NOT NULL DEFAULT 0,
		cache_read_tokens INTEGER NOT NULL DEFAULT 0,
		cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
		cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
		output_tokens INTEGER NOT NULL DEFAULT 0,
		reasoning_tokens INTEGER NOT NULL DEFAULT 0,
		context_tokens INTEGER,
		context_window INTEGER,
		est_cost_micro_usd INTEGER,
		cost_lower_bound INTEGER NOT NULL DEFAULT false,
		observed_at TEXT,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (session_id, model, run_key)
	)`,
	"CREATE INDEX IF NOT EXISTS idx_session_usage_updated_at ON session_usage(updated_at)",
	`CREATE TABLE IF NOT EXISTS session_usage_runs (
		session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
		run_key TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (session_id, run_key)
	)`,
	"CREATE INDEX IF NOT EXISTS idx_session_usage_runs_created_at ON session_usage_runs(created_at)",
	"CREATE INDEX IF NOT EXISTS idx_managed_sessions_provider_thread_id ON managed_sessions(provider_thread_id)",
];
