/**
 * An env number snapped into [min, max]; unset, blank or non-numeric gives
 * the fallback. `config` evaluates it once at import; a caller that must see the environment now calls it itself.
 */
export function clampedEnvNumber(name: string, fallback: number, min: number, max: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

/** Longest time one LLM call may be given; the clamp and `llmFetch` share it. */
export const MAX_LLM_CALL_TIMEOUT_SECONDS = 1800;

export type TranscriptSyncSetting = "auto" | "on" | "off";

/** D2: values are trimmed and case-insensitive; anything else means off, and is reported. */
export function parseTranscriptSyncSetting(raw: string | undefined): {
	setting: TranscriptSyncSetting;
	invalidValue: string | null;
} {
	const value = (raw ?? "").trim().toLowerCase();
	if (value === "" || value === "auto") return { setting: "auto", invalidValue: null };
	if (["on", "true", "1", "yes"].includes(value)) return { setting: "on", invalidValue: null };
	if (["off", "false", "0"].includes(value)) return { setting: "off", invalidValue: null };
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	const cleaned = (raw ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 64);
	return { setting: "off", invalidValue: cleaned };
}

export const config = {
	port: Number(process.env.PORT || 3000),
	host: process.env.HOST || "127.0.0.1",
	databaseUrl: process.env.DATABASE_URL || "",
	publicUrl: process.env.PUBLIC_URL || "http://localhost:3000",
	// D19: the default above is wrong for a remote relay, so the relay
	// installer needs to know whether PUBLIC_URL was actually set.
	publicUrlExplicit: Boolean(process.env.PUBLIC_URL),
	logLevel: (process.env.LOG_LEVEL || "info") as "debug" | "info" | "warn" | "error",
	initialApiKey: process.env.AGENTPULSE_INITIAL_API_KEY || "",
	disableAuth: process.env.DISABLE_AUTH === "true",
	isProduction: process.env.NODE_ENV === "production",
	// Exact "true" only. Opts a solo production server out of the Secure
	// session-cookie attribute (plain-http LAN). See auth/session-cookie.ts.
	insecureCookies: process.env.AGENTPULSE_INSECURE_COOKIES === "true",
	dataDir: process.env.DATA_DIR || "./data",
	sqlitePathOverride: process.env.SQLITE_PATH || "",

	/**
	 * AGEN-163: whether the server reads agents' transcript files (assistant replies). `auto` (also unset or
	 * empty) is on in solo mode and off in team mode; `on` and `off` are what they say. Anything unrecognised is
	 * `off`, with the offending value (cleaned, at most 64 characters) in `transcriptSyncInvalidValue` for one
	 * boot warning. Read from the environment on each access, like the mode, so a test can set it.
	 */
	get transcriptSync(): TranscriptSyncSetting {
		return parseTranscriptSyncSetting(process.env.AGENTPULSE_TRANSCRIPT_SYNC).setting;
	},
	get transcriptSyncInvalidValue(): string | null {
		return parseTranscriptSyncSetting(process.env.AGENTPULSE_TRANSCRIPT_SYNC).invalidValue;
	},

	/**
	 * AGEN-24: how often the event-retention pass ticks. The pass itself is
	 * a no-op unless the operator has set the `eventsRetentionDays` setting
	 * to a positive integer (see services/retention-service.ts) — this
	 * interval only controls how promptly a configured cutoff is enforced,
	 * not whether it runs at all.
	 *
	 * percy review (TB10 item 6): clamped to [60s, 24h], following the exact
	 * AGENTPULSE_PG_POOL_MAX pattern in db/client.ts — an out-of-range or
	 * non-integer value is not snapped to the nearest boundary, it's
	 * rejected wholesale and falls back to the 1-hour default, with a
	 * warning. Memoized like `forwardauthTrustSecret` below (env is read
	 * once per process lifetime); `configurable: true` lets tests reset it.
	 */
	get retentionIntervalMs(): number {
		if (Object.prototype.hasOwnProperty.call(this, "_retentionIntervalMs")) {
			return (this as unknown as { _retentionIntervalMs: number })._retentionIntervalMs;
		}
		const MIN_MS = 60_000; // 60s
		const MAX_MS = 24 * 60 * 60 * 1000; // 24h
		const DEFAULT_MS = 60 * 60 * 1000; // 1h
		const raw = Number(process.env.AGENTPULSE_RETENTION_INTERVAL_MS ?? DEFAULT_MS);
		const resolved = Number.isInteger(raw) && raw >= MIN_MS && raw <= MAX_MS ? raw : DEFAULT_MS;
		if (process.env.AGENTPULSE_RETENTION_INTERVAL_MS && resolved !== raw) {
			const sanitized = String(process.env.AGENTPULSE_RETENTION_INTERVAL_MS)
				.replace(/[\r\n]/g, "\\n")
				.slice(0, 50);
			console.warn(
				`[config] AGENTPULSE_RETENTION_INTERVAL_MS=${sanitized} is invalid (must be an integer in [${MIN_MS}, ${MAX_MS}]); falling back to ${resolved}`,
			);
		}
		Object.defineProperty(this, "_retentionIntervalMs", {
			value: resolved,
			writable: true,
			configurable: true,
		});
		return resolved;
	},

	// AI watcher feature — two-level opt-in. AGENTPULSE_AI_ENABLED gates the
	// feature surface at boot (tables, routes, UI); a runtime settings toggle
	// controls whether the compiled-in feature actually runs. When enabled,
	// AGENTPULSE_SECRETS_KEY must be set — it encrypts provider credentials.
	aiEnabled: process.env.AGENTPULSE_AI_ENABLED === "true",
	secretsKey: process.env.AGENTPULSE_SECRETS_KEY || "",

	// Vector embeddings for semantic search — third-tier opt-in beyond the AI
	// flag. AGENTPULSE_VECTOR_SEARCH gates the embeddings table, ingest
	// indexing, and Settings UI. Unset = the feature is invisible (no table,
	// no UI, no embed calls). Set = surface is built; users still toggle on
	// at runtime in Settings.
	vectorSearchEnabled: process.env.AGENTPULSE_VECTOR_SEARCH === "true",

	// Bounds on the Ask turn's semantic scan over `event_embeddings` (see
	// services/ai/embeddings/vector-scan.ts). The scan reads newest vectors
	// first and stops at whichever budget it reaches first; all concurrent
	// scans together use at most `vectorScanCpuShare` of CPU. The scan reads
	// these fields on every call, so they are plain numbers a test can set.
	vectorScanMaxRows: Math.floor(
		clampedEnvNumber("AGENTPULSE_VECTOR_SCAN_MAX_ROWS", 50_000, 1_000, 5_000_000),
	),
	vectorScanMaxMs: Math.floor(
		clampedEnvNumber("AGENTPULSE_VECTOR_SCAN_MAX_MS", 4_000, 250, 60_000),
	),
	vectorScanCpuShare: clampedEnvNumber("AGENTPULSE_VECTOR_SCAN_CPU_SHARE", 0.3, 0.05, 1),

	// A managed session whose supervisor lease is live is protected from the
	// inactivity sweep only while it has been silent less than this long (a
	// killed terminal bridge under a healthy host would otherwise stay Active
	// forever). Read on every sweep, so a test can set it.
	managedSessionMaxSilenceMs:
		clampedEnvNumber("AGENTPULSE_MANAGED_SESSION_MAX_SILENCE_HOURS", 72, 1, 720) * 3_600_000,

	// How many Ask turns may run at once, across the web and Telegram (see
	// services/ask/ask-turn-limiter.ts). Read on every acquisition.
	askMaxConcurrent: Math.floor(clampedEnvNumber("AGENTPULSE_ASK_MAX_CONCURRENT", 2, 1, 8)),

	// Time limit of an Ask answer and of a per-session Q&A answer, per call.
	// The call that carries the whole conversation context and decodes the
	// answer is the slowest one an Ask turn makes (prefill of the context
	// block plus the answer's tokens). Read on every call.
	askAnswerTimeoutSeconds: Math.floor(
		clampedEnvNumber(
			"AGENTPULSE_ASK_ANSWER_TIMEOUT_SECONDS",
			180,
			30,
			MAX_LLM_CALL_TIMEOUT_SECONDS,
		),
	),
	// Time limit of the short helper calls: the Ask intent classifiers, the Ask
	// query expander and the alert-rule yes/no classifier. They produce a few
	// tokens, so on a warm model they take about two seconds; the limit covers a
	// model that has to load first (one measurement: a cold 27B-class model
	// answered a 64-token call in about 8 seconds), with room for a queue
	// behind another call. Read on every call.
	aiHelperTimeoutSeconds: Math.floor(
		clampedEnvNumber("AGENTPULSE_AI_HELPER_TIMEOUT_SECONDS", 20, 5, 300),
	),

	// Time limit of the attempt on the fast provider (Settings, AI: "Use for quick
	// calls"), capped at the call's own limit. A fast provider that is down or
	// stuck should cost a few seconds, not the whole helper limit, before the call
	// is repeated on the default provider: the worst case is this plus
	// `aiHelperTimeoutSeconds`. Read on every call.
	aiFastProviderTimeoutSeconds: Math.floor(
		clampedEnvNumber("AGENTPULSE_AI_FAST_PROVIDER_TIMEOUT_SECONDS", 5, 1, 60),
	),

	// The session-summary model call's time limit, per call (the repair call
	// gets it too). The lease, the watchdog, the stuck-row judgement,
	// retention's spare window and the breaker window all derive from it.
	// Replicas must agree on it.
	sessionSummaryTimeoutSeconds: Math.floor(
		clampedEnvNumber(
			"AGENTPULSE_SESSION_SUMMARY_TIMEOUT_SECONDS",
			360,
			30,
			MAX_LLM_CALL_TIMEOUT_SECONDS,
		),
	),

	// Time limit of one watcher model call, per call: the Continue decision and
	// the Notify status note. Each is a short JSON answer, but a reasoning-off
	// call on a cold local model can still need a while to load first. Read on
	// every call.
	watcherCallTimeoutSeconds: Math.floor(
		clampedEnvNumber("AGENTPULSE_WATCHER_TIMEOUT_SECONDS", 90, 10, MAX_LLM_CALL_TIMEOUT_SECONDS),
	),

	// Telegram HITL channel — instance-wide bot token serves every
	// per-user channel enrollment. When unset, Telegram features stay
	// dark regardless of the labs flag.
	telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
	telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || "",

	// Local accounts. When DISABLE_AUTH=false (default), local username+
	// password auth is always available. Bootstrap a first admin by
	// setting AGENTPULSE_LOCAL_ADMIN_USERNAME / _PASSWORD; first-run
	// signup is otherwise gated by AGENTPULSE_ALLOW_SIGNUP and only fires
	// when the users table is empty.
	allowSignup: process.env.AGENTPULSE_ALLOW_SIGNUP === "true",
	localAdminUsername: process.env.AGENTPULSE_LOCAL_ADMIN_USERNAME || "",
	localAdminPassword: process.env.AGENTPULSE_LOCAL_ADMIN_PASSWORD || "",

	// Generic forwardauth configuration. When non-empty, every request that carries
	// forwardauth identity headers MUST also carry the verify header with this value
	// (set via a property mapping in the upstream IdP). The middleware strips all
	// forwardauth headers on mismatch so forged headers can't pass through.
	// Empty = trust gate disabled (startup warning emitted; not recommended in prod).
	//
	// Header names are configurable via FORWARDAUTH_HEADER_* env vars so any
	// forwardauth-capable IdP (Authentik (default), Authelia, oauth2-proxy, Pomerium,
	// Cloudflare Access, etc.) works without code changes.

	// Lookup table of Authentik default header names. Reads FORWARDAUTH_HEADER_<SLOT>
	// at call time so env overrides take effect in tests without re-importing config.
	forwardauthHeader(
		slot: "username" | "email" | "groups" | "name" | "uid" | "verify" | "strip_prefix",
	): string {
		const HEADER_ENV_KEYS: Record<typeof slot, string> = {
			username: "FORWARDAUTH_HEADER_USERNAME",
			email: "FORWARDAUTH_HEADER_EMAIL",
			groups: "FORWARDAUTH_HEADER_GROUPS",
			name: "FORWARDAUTH_HEADER_NAME",
			uid: "FORWARDAUTH_HEADER_UID",
			verify: "FORWARDAUTH_HEADER_VERIFY",
			strip_prefix: "FORWARDAUTH_HEADER_STRIP_PREFIX",
		};
		const HEADER_DEFAULTS: Record<typeof slot, string> = {
			username: "X-Authentik-Username",
			email: "X-Authentik-Email",
			groups: "X-Authentik-Groups",
			name: "X-Authentik-Name",
			uid: "X-Authentik-Uid",
			verify: "X-Authentik-Verify",
			strip_prefix: "X-Authentik-",
		};
		return process.env[HEADER_ENV_KEYS[slot]] || HEADER_DEFAULTS[slot];
	},

	// The configured forwardauth provider label (e.g. "authentik", "authelia").
	// Free-form string — only "authentik" triggers provider-specific behaviour
	// (signOutUrl). All other values are UI labels only.
	get forwardauthProvider(): string {
		return process.env.FORWARDAUTH_PROVIDER || "authentik";
	},

	// The forwardauth trust secret. Reads FORWARDAUTH_TRUST_SECRET first, then
	// the deprecated AGENTPULSE_AUTHENTIK_TRUST_SECRET as a fallback.
	// Memoized on first access — env is read at module load and cannot change
	// at runtime (consistent with the dialect getter pattern).
	// writable: true so tests can delete the cached value to pick up env changes.
	get forwardauthTrustSecret(): string {
		if (Object.prototype.hasOwnProperty.call(this, "_forwardauthTrustSecret")) {
			return (this as unknown as { _forwardauthTrustSecret: string })._forwardauthTrustSecret;
		}
		const resolved =
			process.env.FORWARDAUTH_TRUST_SECRET || process.env.AGENTPULSE_AUTHENTIK_TRUST_SECRET || "";
		Object.defineProperty(this, "_forwardauthTrustSecret", {
			value: resolved,
			writable: true,
			configurable: true,
		});
		return resolved;
	},

	/**
	 * @deprecated Use config.forwardauthTrustSecret instead.
	 * Retained for one release as a back-compat alias.
	 * Callers in private overlays or extensions continue to work.
	 */
	get authentikTrustSecret(): string {
		return this.forwardauthTrustSecret;
	},

	// Comma-separated list of allowed WebSocket origins, derived from PUBLIC_URL.
	// Example: "https://agentpulse.example.com,http://localhost:5173"
	// The first entry is treated as the canonical public URL; extras are dev origins.
	get allowedOrigins(): string[] {
		const raw = process.env.PUBLIC_URL || "http://localhost:3000";
		return raw
			.split(",")
			.map((u) => u.trim())
			.filter(Boolean)
			.map((u) => new URL(u).origin);
	},

	/** @deprecated use config.dialect directly; this alias removed in next campaign. */
	get useSqlite(): boolean {
		return this.dialect === "sqlite";
	},

	/**
	 * Resolved dialect for this process lifetime. Resolution rule:
	 *   - empty / undefined DATABASE_URL → "sqlite"
	 *   - starts with "postgres:" or "postgresql:" → "postgres"
	 *   - anything else (e.g. a file path)  → "sqlite"
	 *
	 * Memoized on first access: databaseUrl is read from process.env at
	 * module load and cannot change at runtime, so the memo is safe.
	 */
	get dialect(): "sqlite" | "postgres" {
		// Lazily resolve and cache on the object itself to avoid re-running the
		// check on every hot-path call (dexter L-1 concern).
		if (Object.prototype.hasOwnProperty.call(this, "_dialect")) {
			return (this as unknown as { _dialect: "sqlite" | "postgres" })._dialect;
		}
		const url = this.databaseUrl;
		const resolved: "sqlite" | "postgres" =
			url && (url.startsWith("postgres:") || url.startsWith("postgresql:")) ? "postgres" : "sqlite";
		Object.defineProperty(this, "_dialect", { value: resolved, writable: false });
		return resolved;
	},

	get sqlitePath(): string {
		if (this.sqlitePathOverride) return this.sqlitePathOverride;
		return `${this.dataDir}/agentpulse.db`;
	},

	/**
	 * Instance mode, env form: AGENTPULSE_MODE with surrounding whitespace
	 * removed, or null when unset or blank. Any value, valid or not — boot
	 * uses this to tell "unset" from "set to something unrecognised".
	 */
	get modeEnvRaw(): string | null {
		const trimmed = (process.env.AGENTPULSE_MODE ?? "").trim();
		return trimmed === "" ? null : trimmed;
	},

	/**
	 * Instance mode, env form. "solo" | "team" when AGENTPULSE_MODE is set to
	 * one of those two values (after trimming, ignoring case) — locks the UI
	 * and overrides the stored instance.mode setting. Null when unset or
	 * unrecognised; an unrecognised value is not coerced here, and
	 * assertBootable refuses to boot on it (see modeEnvRaw), so a typo can
	 * neither silently lock the install into the wrong mode nor be ignored.
	 */
	get modeEnv(): "solo" | "team" | null {
		const raw = this.modeEnvRaw?.toLowerCase();
		return raw === "solo" || raw === "team" ? raw : null;
	},

	/**
	 * SSO subjects promoted to admin at resolve time. Comma-separated;
	 * entries are trimmed and empty entries dropped. Each entry is a subject
	 * (the stable uid, never the display username) of the configured
	 * forwardauth provider; it only takes effect for a row of that provider
	 * whose persisted subject_source is "uid", and for a request whose subject
	 * also came from the uid header (see user-identity.ts).
	 */
	get adminSsoSubjects(): string[] {
		const raw = process.env.AGENTPULSE_ADMIN_SSO_SUBJECTS || "";
		return raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	},
};
