/**
 * The legacy SQLite init's statements for the analysis-report tables (migration "analysis_reports", AGEN-165), and
 * the owner-change trigger that Drizzle can't model. The migration files hold the trigger statements verbatim;
 * analysis-migration.test.ts fails when they drift. Same columns, index names and column order as the Drizzle
 * schema (`schema/ai/ai-analysis.ts`) and the migration; legacy-init-parity.test.ts fails when they drift.
 *
 * `analysis_consents` is born with its cascade FK, so it is not in rebuildSessionChildFks.
 */

export const ANALYSIS_OWNER_TRIGGER_NAME = "trg_sessions_owner_change_drops_analysis_consent";
export const ANALYSIS_OWNER_TRIGGER_FUNCTION_POSTGRES_NAME =
	"analysis_consent_drop_on_owner_change";

/**
 * SQLite: any change of a session's owner (including null to a user and back) deletes that session's consent.
 * `IS NOT` is the null-safe comparison. The trigger fires for every writer of `sessions.owner_user_id`.
 */
export const ANALYSIS_OWNER_TRIGGER_SQLITE = `CREATE TRIGGER IF NOT EXISTS ${ANALYSIS_OWNER_TRIGGER_NAME} AFTER UPDATE OF owner_user_id ON sessions WHEN OLD.owner_user_id IS NOT NEW.owner_user_id BEGIN DELETE FROM analysis_consents WHERE session_id = NEW.session_id; END`;

export const ANALYSIS_OWNER_TRIGGER_FUNCTION_POSTGRES = `CREATE OR REPLACE FUNCTION ${ANALYSIS_OWNER_TRIGGER_FUNCTION_POSTGRES_NAME}() RETURNS trigger AS $$
BEGIN
	DELETE FROM analysis_consents WHERE session_id = NEW.session_id;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql`;

/** Postgres: the function, then the trigger (dropped first so a re-run replaces it). */
export const ANALYSIS_OWNER_TRIGGER_STATEMENTS_POSTGRES: readonly string[] = [
	ANALYSIS_OWNER_TRIGGER_FUNCTION_POSTGRES,
	`DROP TRIGGER IF EXISTS ${ANALYSIS_OWNER_TRIGGER_NAME} ON sessions`,
	`CREATE TRIGGER ${ANALYSIS_OWNER_TRIGGER_NAME} AFTER UPDATE OF owner_user_id ON sessions FOR EACH ROW WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id) EXECUTE FUNCTION ${ANALYSIS_OWNER_TRIGGER_FUNCTION_POSTGRES_NAME}()`,
];

export const ANALYSIS_DDL_SQLITE: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS analysis_consents (
		session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
		granted_for_owner_id TEXT,
		granted_by_user_id TEXT,
		granted_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS ai_analysis_quota (
		subject TEXT NOT NULL,
		cap_date TEXT NOT NULL,
		used INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (subject, cap_date)
	)`,
	`CREATE TABLE IF NOT EXISTS ai_analysis_runs (
		id TEXT PRIMARY KEY NOT NULL,
		status TEXT NOT NULL DEFAULT 'queued',
		requested_by_user_id TEXT,
		requested_by_key_id TEXT,
		subject TEXT NOT NULL,
		cap_date TEXT NOT NULL,
		active_subject TEXT,
		spend_reserved INTEGER NOT NULL DEFAULT 0,
		quota_released INTEGER NOT NULL DEFAULT 0,
		time_from TEXT NOT NULL,
		time_to TEXT NOT NULL,
		lease_token TEXT,
		lease_expires_at TEXT,
		attempt_count INTEGER NOT NULL DEFAULT 0,
		last_error_code TEXT,
		started_at TEXT,
		completed_at TEXT,
		prompt_version TEXT,
		provider_kind TEXT,
		provider_model TEXT,
		input_tokens INTEGER,
		output_tokens INTEGER,
		cost_cents INTEGER,
		purged_reason TEXT,
		purged_at TEXT,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		scope_sessions TEXT,
		excluded_session_ids TEXT,
		coverage TEXT,
		report TEXT,
		provenance TEXT
	)`,
	"CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_analysis_runs_active_subject ON ai_analysis_runs(active_subject)",
	"CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_status_lease ON ai_analysis_runs(status, lease_expires_at)",
	"CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_created ON ai_analysis_runs(created_at)",
	"CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_subject_created ON ai_analysis_runs(subject, created_at)",
	`CREATE TABLE IF NOT EXISTS ai_analysis_run_sessions (
		run_id TEXT NOT NULL REFERENCES ai_analysis_runs(id) ON DELETE CASCADE,
		session_id TEXT NOT NULL,
		ordinal INTEGER NOT NULL,
		included INTEGER,
		exclusion TEXT,
		PRIMARY KEY (run_id, session_id)
	)`,
	"CREATE INDEX IF NOT EXISTS idx_ai_analysis_run_sessions_session_id ON ai_analysis_run_sessions(session_id)",
	ANALYSIS_OWNER_TRIGGER_SQLITE,
];
