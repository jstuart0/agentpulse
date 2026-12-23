#!/usr/bin/env bun
/**
 * Read-only diagnostic CLI (`bun run diagnose`) for AgentPulse instances.
 *
 * Inspects configuration, database connectivity and row counts, active
 * supervisors, LLM provider reachability, notification channels, and AI
 * watcher queue health without mutating the database or upstream services.
 *
 * Exits 0 when no checks fail, 1 when any check fails.
 */

import { Database } from "bun:sqlite";
import { createDecipheriv, scryptSync } from "node:crypto";
import { existsSync } from "node:fs";
import postgres from "postgres";
import { listAvailableModels } from "../src/server/services/ai/llm/list-models.js";
import type {
	ListModelsError,
	ListModelsInput,
	ListModelsResult,
} from "../src/server/services/ai/llm/list-models.js";
import { KNOWN_PROVIDER_KINDS, type ProviderKind } from "../src/server/services/ai/llm/types.js";
import { getTelegramPollerStatus } from "../src/server/services/channels/telegram-poller.js";
import { deriveSupervisorStatus } from "../src/server/services/supervisor-liveness.js";
import { fetchCapped } from "../src/shared/capped-fetch.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DiagnosticCheck {
	section: string;
	name: string;
	status: CheckStatus;
	detail: string;
}

export interface DiagnosticReport {
	checks: DiagnosticCheck[];
	failCount: number;
	warnCount: number;
}

export interface TelegramWebhookProbeResult {
	ok: boolean;
	url?: string;
	pendingUpdateCount?: number;
	lastErrorMessage?: string | null;
	error?: string;
}

export interface DiagnoseOptions {
	env?: Record<string, string | undefined>;
	nowMs?: number;
	probeTimeoutMs?: number;
	probeModels?: (input: ListModelsInput) => Promise<ListModelsResult | ListModelsError>;
	probeTelegramWebhook?: (
		botToken: string,
		timeoutMs: number,
	) => Promise<TelegramWebhookProbeResult>;
	readPollerStatus?: () => {
		running: boolean;
		lastPollAt: string | null;
		lastError: string | null;
	};
}

interface ReadOnlyDb {
	dialect: "sqlite" | "postgres";
	ping(): Promise<void>;
	hasTable(tableName: string): Promise<boolean>;
	countTable(tableName: string): Promise<number>;
	queryRows<T extends Record<string, unknown>>(sqlText: string, params?: unknown[]): Promise<T[]>;
	close(): Promise<void>;
}

interface SupervisorRow extends Record<string, unknown> {
	id: string;
	host_name: string;
	last_heartbeat_at: string | null;
	heartbeat_lease_expires_at: string | null;
	enrollment_state: string | null;
}

interface LlmProviderRow extends Record<string, unknown> {
	id: string;
	name: string;
	kind: string;
	model: string;
	base_url: string | null;
	credential_ciphertext: string;
	is_default: number | boolean;
}

interface SettingRow extends Record<string, unknown> {
	value: unknown;
}

interface ChannelRow extends Record<string, unknown> {
	kind: string;
	status: string;
}

interface WatcherRunRow extends Record<string, unknown> {
	status: string;
	lease_expires_at: string | null;
	session_id: string;
}

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function decryptWithKey(ciphertextBase64: string, secretsKey: string): string {
	if (!secretsKey) {
		throw new Error("AGENTPULSE_SECRETS_KEY is not set");
	}
	const buf = Buffer.from(ciphertextBase64, "base64");
	if (buf.length < SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH + 1) {
		throw new Error("Ciphertext too short to be valid");
	}
	const salt = buf.subarray(0, SALT_LENGTH);
	const iv = buf.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
	const authTag = buf.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);
	const ciphertext = buf.subarray(SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);
	const key = scryptSync(secretsKey, salt, KEY_LENGTH);
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(authTag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function resolveDialect(databaseUrl: string): "sqlite" | "postgres" {
	return databaseUrl.startsWith("postgres:") || databaseUrl.startsWith("postgresql:")
		? "postgres"
		: "sqlite";
}

function resolveSqlitePath(env: Record<string, string | undefined>): string {
	if (env.SQLITE_PATH) return env.SQLITE_PATH;
	const dataDir = env.DATA_DIR || "./data";
	return `${dataDir}/agentpulse.db`;
}

export function formatAge(isoOrSqlTimestamp: string | null | undefined, nowMs: number): string {
	if (!isoOrSqlTimestamp) return "unknown";
	const normalized =
		isoOrSqlTimestamp.includes("T") || isoOrSqlTimestamp.endsWith("Z")
			? isoOrSqlTimestamp
			: `${isoOrSqlTimestamp.replace(" ", "T")}Z`;
	const parsed = Date.parse(normalized);
	if (!Number.isFinite(parsed)) return "unknown";
	const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
	if (diffSec < 60) return `${diffSec}s ago`;
	if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
	if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
	return `${Math.floor(diffSec / 86_400)}d ago`;
}

async function openReadOnlyDb(env: Record<string, string | undefined>): Promise<ReadOnlyDb> {
	const databaseUrl = env.DATABASE_URL || "";
	const dialect = resolveDialect(databaseUrl);

	if (dialect === "postgres") {
		const sql = postgres(databaseUrl, {
			max: 1,
			idle_timeout: 2,
			connect_timeout: 5,
			connection: {
				TimeZone: "UTC",
				default_transaction_read_only: true,
			},
		});
		return {
			dialect: "postgres",
			async ping() {
				await sql`SELECT 1`;
			},
			async hasTable(tableName: string) {
				const rows = await sql<{ present: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM information_schema.tables
						WHERE table_schema = 'public' AND table_name = ${tableName}
					) AS present
				`;
				return Boolean(rows[0]?.present);
			},
			async countTable(tableName: string) {
				const rows = await sql.unsafe<{ count: string | number }[]>(
					`SELECT COUNT(*) AS count FROM "${tableName}"`,
				);
				return Number(rows[0]?.count ?? 0);
			},
			async queryRows<T extends Record<string, unknown>>(sqlText: string, params: unknown[] = []) {
				return (await sql.unsafe(sqlText, params as never[])) as unknown as T[];
			},
			async close() {
				await sql.end({ timeout: 2 });
			},
		};
	}

	const dbPath = resolveSqlitePath(env);
	if (!existsSync(dbPath)) {
		throw new Error(`SQLite database file not found at ${dbPath}`);
	}
	const sqlite = new Database(dbPath, { readonly: true });
	return {
		dialect: "sqlite",
		async ping() {
			sqlite.prepare("SELECT 1").get();
		},
		async hasTable(tableName: string) {
			const row = sqlite
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
				.get(tableName);
			return row !== null && row !== undefined;
		},
		async countTable(tableName: string) {
			const row = sqlite.prepare(`SELECT COUNT(*) AS count FROM "${tableName}"`).get() as {
				count: number;
			} | null;
			return Number(row?.count ?? 0);
		},
		async queryRows<T extends Record<string, unknown>>(sqlText: string, params: unknown[] = []) {
			return sqlite.prepare(sqlText).all(...(params as never[])) as T[];
		},
		async close() {
			sqlite.close();
		},
	};
}

async function defaultProbeTelegramWebhook(
	botToken: string,
	timeoutMs: number,
): Promise<TelegramWebhookProbeResult> {
	const res = await fetchCapped(`https://api.telegram.org/bot${botToken}/getWebhookInfo`, {
		deadlineMs: timeoutMs,
		maxBytes: 64 * 1024,
	});
	if (!res.ok) {
		return { ok: false, error: res.status ? `HTTP ${res.status}` : res.code };
	}
	try {
		const parsed = JSON.parse(res.body) as {
			ok?: boolean;
			description?: string;
			result?: {
				url?: string;
				pending_update_count?: number;
				last_error_message?: string;
			};
		};
		if (!parsed.ok || !parsed.result) {
			return { ok: false, error: parsed.description || "Telegram API returned ok=false" };
		}
		return {
			ok: true,
			url: parsed.result.url ?? "",
			pendingUpdateCount: parsed.result.pending_update_count ?? 0,
			lastErrorMessage: parsed.result.last_error_message ?? null,
		};
	} catch {
		return { ok: false, error: "Invalid JSON from Telegram getWebhookInfo" };
	}
}

function checkConfig(env: Record<string, string | undefined>): DiagnosticCheck[] {
	const checks: DiagnosticCheck[] = [];
	const databaseUrl = env.DATABASE_URL || "";
	const dialect = resolveDialect(databaseUrl);
	const disableAuth = env.DISABLE_AUTH === "true";
	const aiEnabled = env.AGENTPULSE_AI_ENABLED === "true";
	const secretsKeyPresent = Boolean(env.AGENTPULSE_SECRETS_KEY);

	checks.push({
		section: "Config",
		name: "DATABASE_URL",
		status: "ok",
		detail: databaseUrl
			? `configured (${dialect})`
			: `unset (defaulting to sqlite at ${resolveSqlitePath(env)})`,
	});

	checks.push({
		section: "Config",
		name: "DISABLE_AUTH",
		status: disableAuth ? "warn" : "ok",
		detail: disableAuth ? "true (authentication disabled)" : "false (authentication enabled)",
	});

	checks.push({
		section: "Config",
		name: "AGENTPULSE_AI_ENABLED",
		status: "ok",
		detail: aiEnabled ? "true" : "false",
	});

	checks.push({
		section: "Config",
		name: "AGENTPULSE_SECRETS_KEY",
		status: secretsKeyPresent ? "ok" : aiEnabled ? "fail" : "warn",
		detail: secretsKeyPresent
			? "present"
			: aiEnabled
				? "missing (required when AGENTPULSE_AI_ENABLED=true)"
				: "unset (required for encrypted AI/channel credentials)",
	});

	return checks;
}

async function checkDatabase(db: ReadOnlyDb): Promise<DiagnosticCheck[]> {
	await db.ping();
	const tables = ["sessions", "events", "api_keys"] as const;
	const counts: string[] = [];
	const missing: string[] = [];
	for (const table of tables) {
		if (await db.hasTable(table)) {
			const count = await db.countTable(table);
			counts.push(`${table}=${count}`);
		} else {
			missing.push(table);
		}
	}
	if (missing.length > 0) {
		return [
			{
				section: "Database",
				name: `Connection (${db.dialect})`,
				status: "fail",
				detail: `SELECT 1 ok, but missing tables: ${missing.join(", ")}`,
			},
		];
	}
	return [
		{
			section: "Database",
			name: `Connection (${db.dialect})`,
			status: "ok",
			detail: `SELECT 1 ok (${counts.join(", ")})`,
		},
	];
}

async function checkSupervisors(db: ReadOnlyDb, nowMs: number): Promise<DiagnosticCheck[]> {
	if (!(await db.hasTable("supervisors"))) {
		return [
			{
				section: "Supervisors",
				name: "Registry",
				status: "warn",
				detail: "supervisors table not initialized",
			},
		];
	}
	const rows = await db.queryRows<SupervisorRow>(
		"SELECT id, host_name, last_heartbeat_at, heartbeat_lease_expires_at, enrollment_state FROM supervisors ORDER BY last_heartbeat_at DESC",
	);
	if (rows.length === 0) {
		return [
			{
				section: "Supervisors",
				name: "Active supervisors",
				status: "ok",
				detail: "0 registered",
			},
		];
	}
	let activeCount = 0;
	let revokedCount = 0;
	for (const row of rows) {
		if (row.enrollment_state === "revoked") {
			revokedCount += 1;
			continue;
		}
		const status = deriveSupervisorStatus(
			row.heartbeat_lease_expires_at ?? "",
			row.enrollment_state ?? "active",
			nowMs,
		);
		if (status === "connected") activeCount += 1;
	}
	const latestAge = formatAge(rows[0]?.last_heartbeat_at, nowMs);
	const staleCount = rows.length - activeCount - revokedCount;
	const status: CheckStatus = activeCount > 0 ? "ok" : staleCount > 0 ? "warn" : "ok";
	return [
		{
			section: "Supervisors",
			name: "Active supervisors",
			status,
			detail: `${activeCount}/${rows.length} active (stale=${staleCount}, revoked=${revokedCount}, latest heartbeat ${latestAge})`,
		},
	];
}

async function checkLlmProviders(
	db: ReadOnlyDb,
	env: Record<string, string | undefined>,
	probeModels: (input: ListModelsInput) => Promise<ListModelsResult | ListModelsError>,
	timeoutMs: number,
): Promise<DiagnosticCheck[]> {
	if (!(await db.hasTable("llm_providers"))) {
		return [
			{
				section: "LLM Providers",
				name: "Providers",
				status: "ok",
				detail: "llm_providers table not initialized",
			},
		];
	}
	const rows = await db.queryRows<LlmProviderRow>(
		"SELECT id, name, kind, model, base_url, credential_ciphertext, is_default FROM llm_providers ORDER BY is_default DESC, name ASC",
	);
	if (rows.length === 0) {
		return [
			{
				section: "LLM Providers",
				name: "Providers",
				status: "ok",
				detail: "none configured",
			},
		];
	}

	const secretsKey = env.AGENTPULSE_SECRETS_KEY || "";
	const checks: DiagnosticCheck[] = [];
	for (const row of rows) {
		const kind = row.kind as ProviderKind;
		if (!KNOWN_PROVIDER_KINDS.includes(kind)) {
			checks.push({
				section: "LLM Providers",
				name: `${row.name} (${row.kind})`,
				status: "fail",
				detail: `unknown provider kind "${row.kind}"`,
			});
			continue;
		}
		let apiKey: string;
		try {
			apiKey = decryptWithKey(row.credential_ciphertext, secretsKey);
		} catch (err) {
			checks.push({
				section: "LLM Providers",
				name: `${row.name} (${kind})`,
				status: "fail",
				detail: `unable to decrypt credential: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}
		const probe = await probeModels({
			kind,
			baseUrl: row.base_url ?? undefined,
			apiKey,
			timeoutMs,
		});
		if (probe.ok) {
			checks.push({
				section: "LLM Providers",
				name: `${row.name} (${kind})`,
				status: "ok",
				detail: `reachable (${probe.models.length} models, configured=${row.model})`,
			});
		} else {
			checks.push({
				section: "LLM Providers",
				name: `${row.name} (${kind})`,
				status: "fail",
				detail: `unreachable: ${probe.error}`,
			});
		}
	}
	return checks;
}

interface StoredTelegramCreds {
	botTokenCiphertext?: string;
	webhookSecretCiphertext?: string;
	deliveryMode?: "webhook" | "polling";
}

async function readTelegramConfig(
	db: ReadOnlyDb,
	env: Record<string, string | undefined>,
): Promise<{
	source: "db" | "env" | "missing";
	deliveryMode: "webhook" | "polling";
	botToken: string | null;
	webhookSecretPresent: boolean;
	decryptError?: string;
}> {
	const secretsKey = env.AGENTPULSE_SECRETS_KEY || "";
	if (await db.hasTable("settings")) {
		const rows = await db.queryRows<SettingRow>(
			"SELECT value FROM settings WHERE key = 'telegram:credentials' LIMIT 1",
		);
		if (rows.length > 0 && rows[0]?.value != null) {
			let stored: StoredTelegramCreds | null = null;
			try {
				stored =
					typeof rows[0].value === "string"
						? (JSON.parse(rows[0].value) as StoredTelegramCreds)
						: (rows[0].value as StoredTelegramCreds);
			} catch {
				stored = null;
			}
			if (stored && (stored.botTokenCiphertext || stored.webhookSecretCiphertext)) {
				try {
					const botToken = stored.botTokenCiphertext
						? decryptWithKey(stored.botTokenCiphertext, secretsKey)
						: null;
					const webhookSecret = stored.webhookSecretCiphertext
						? decryptWithKey(stored.webhookSecretCiphertext, secretsKey)
						: null;
					return {
						source: "db",
						deliveryMode: stored.deliveryMode ?? "polling",
						botToken,
						webhookSecretPresent: Boolean(webhookSecret),
					};
				} catch (err) {
					return {
						source: "db",
						deliveryMode: stored.deliveryMode ?? "polling",
						botToken: null,
						webhookSecretPresent: Boolean(stored.webhookSecretCiphertext),
						decryptError: err instanceof Error ? err.message : String(err),
					};
				}
			}
		}
	}
	const envToken = env.TELEGRAM_BOT_TOKEN || null;
	const envSecret = env.TELEGRAM_WEBHOOK_SECRET || null;
	if (envToken || envSecret) {
		return {
			source: "env",
			deliveryMode: "webhook",
			botToken: envToken,
			webhookSecretPresent: Boolean(envSecret),
		};
	}
	return {
		source: "missing",
		deliveryMode: "polling",
		botToken: null,
		webhookSecretPresent: false,
	};
}

async function checkNotificationChannels(
	db: ReadOnlyDb,
	env: Record<string, string | undefined>,
	nowMs: number,
	probeTelegramWebhook: (
		botToken: string,
		timeoutMs: number,
	) => Promise<TelegramWebhookProbeResult>,
	readPollerStatus: () => { running: boolean; lastPollAt: string | null; lastError: string | null },
	timeoutMs: number,
): Promise<DiagnosticCheck[]> {
	const checks: DiagnosticCheck[] = [];
	const tg = await readTelegramConfig(db, env);

	if (tg.decryptError) {
		checks.push({
			section: "Notification Channels",
			name: "Telegram",
			status: "fail",
			detail: `credentials stored in db (mode=${tg.deliveryMode}) but could not be decrypted: ${tg.decryptError}`,
		});
	} else if (tg.source === "missing" || !tg.botToken) {
		checks.push({
			section: "Notification Channels",
			name: "Telegram",
			status: "ok",
			detail: "not configured",
		});
	} else {
		const webhook = await probeTelegramWebhook(tg.botToken, timeoutMs);
		if (!webhook.ok) {
			checks.push({
				section: "Notification Channels",
				name: "Telegram",
				status: "fail",
				detail: `source=${tg.source}, mode=${tg.deliveryMode}, API probe failed: ${webhook.error}`,
			});
		} else if (tg.deliveryMode === "webhook") {
			const hasUrl = Boolean(webhook.url);
			const status: CheckStatus =
				!hasUrl || !tg.webhookSecretPresent ? "fail" : webhook.lastErrorMessage ? "warn" : "ok";
			const parts = [
				`source=${tg.source}`,
				"mode=webhook",
				hasUrl ? `url=${webhook.url}` : "url=unset",
				`secret=${tg.webhookSecretPresent ? "set" : "missing"}`,
				`pending=${webhook.pendingUpdateCount ?? 0}`,
			];
			if (webhook.lastErrorMessage) {
				parts.push(`last_error="${webhook.lastErrorMessage}"`);
			}
			checks.push({
				section: "Notification Channels",
				name: "Telegram",
				status,
				detail: parts.join(", "),
			});
		} else {
			const poller = readPollerStatus();
			const lastPoll = poller.lastPollAt
				? formatAge(poller.lastPollAt, nowMs)
				: "n/a (CLI process)";
			const webhookConflict = Boolean(webhook.url);
			const status: CheckStatus = webhookConflict || poller.lastError ? "warn" : "ok";
			const parts = [
				`source=${tg.source}`,
				"mode=polling",
				`last_poll=${lastPoll}`,
				`pending=${webhook.pendingUpdateCount ?? 0}`,
			];
			if (webhookConflict) {
				parts.push(`webhook_still_set=${webhook.url}`);
			}
			if (poller.lastError) {
				parts.push(`poller_error="${poller.lastError}"`);
			}
			checks.push({
				section: "Notification Channels",
				name: "Telegram",
				status,
				detail: parts.join(", "),
			});
		}
	}

	if (await db.hasTable("notification_channels")) {
		const channels = await db.queryRows<ChannelRow>(
			"SELECT kind, status FROM notification_channels",
		);
		const verified = channels.filter(
			(ch) => ch.status === "verified" || ch.status === "active",
		).length;
		checks.push({
			section: "Notification Channels",
			name: "Enrolled channels",
			status: "ok",
			detail: `${channels.length} total (${verified} verified)`,
		});
	}

	return checks;
}

async function checkAiWatcher(db: ReadOnlyDb, nowMs: number): Promise<DiagnosticCheck[]> {
	if (!(await db.hasTable("ai_watcher_runs"))) {
		return [
			{
				section: "AI Watcher",
				name: "Watcher queue",
				status: "ok",
				detail: "ai_watcher_runs table not initialized",
			},
		];
	}

	const openRuns = await db.queryRows<WatcherRunRow>(
		"SELECT status, lease_expires_at, session_id FROM ai_watcher_runs WHERE status IN ('queued', 'claimed', 'running')",
	);
	let queued = 0;
	let running = 0;
	const stuckSessions = new Set<string>();
	const nowIso = new Date(nowMs).toISOString();

	for (const run of openRuns) {
		if (run.status === "queued") {
			queued += 1;
		} else {
			running += 1;
			if (run.lease_expires_at && run.lease_expires_at < nowIso) {
				stuckSessions.add(run.session_id);
			}
		}
	}

	const status: CheckStatus = stuckSessions.size > 0 ? "fail" : "ok";
	return [
		{
			section: "AI Watcher",
			name: "Watcher queue",
			status,
			detail: `queued=${queued}, running=${running}, stuck_sessions=${stuckSessions.size}`,
		},
	];
}

export async function runDiagnostics(options: DiagnoseOptions = {}): Promise<DiagnosticReport> {
	const env = options.env ?? (process.env as Record<string, string | undefined>);
	const nowMs = options.nowMs ?? Date.now();
	const timeoutMs = options.probeTimeoutMs ?? 5_000;
	const probeModels = options.probeModels ?? listAvailableModels;
	const probeTelegramWebhook = options.probeTelegramWebhook ?? defaultProbeTelegramWebhook;
	const readPollerStatus = options.readPollerStatus ?? getTelegramPollerStatus;

	const checks: DiagnosticCheck[] = [];
	checks.push(...checkConfig(env));

	let db: ReadOnlyDb | null = null;
	try {
		db = await openReadOnlyDb(env);
		checks.push(...(await checkDatabase(db)));
		checks.push(...(await checkSupervisors(db, nowMs)));
		checks.push(...(await checkLlmProviders(db, env, probeModels, timeoutMs)));
		checks.push(
			...(await checkNotificationChannels(
				db,
				env,
				nowMs,
				probeTelegramWebhook,
				readPollerStatus,
				timeoutMs,
			)),
		);
		checks.push(...(await checkAiWatcher(db, nowMs)));
	} catch (err) {
		checks.push({
			section: "Database",
			name: "Connection",
			status: "fail",
			detail: err instanceof Error ? err.message : String(err),
		});
	} finally {
		if (db) {
			await db.close().catch(() => {});
		}
	}

	const failCount = checks.filter((c) => c.status === "fail").length;
	const warnCount = checks.filter((c) => c.status === "warn").length;
	return { checks, failCount, warnCount };
}

export function formatDiagnostics(
	report: DiagnosticReport,
	options: { color?: boolean } = {},
): string {
	const useColor = options.color ?? false;
	const symbolFor = (status: CheckStatus): string => {
		if (status === "ok") return useColor ? "\x1b[32m✓\x1b[0m" : "✓";
		if (status === "warn") return useColor ? "\x1b[33m!\x1b[0m" : "!";
		return useColor ? "\x1b[31m✗\x1b[0m" : "✗";
	};

	const lines: string[] = ["AgentPulse Diagnostics", ""];
	let lastSection = "";
	for (const check of report.checks) {
		if (check.section !== lastSection) {
			if (lastSection) lines.push("");
			lines.push(check.section);
			lastSection = check.section;
		}
		lines.push(`  ${symbolFor(check.status)} ${check.name}: ${check.detail}`);
	}

	lines.push("");
	if (report.failCount === 0) {
		lines.push(
			report.warnCount > 0
				? `AgentPulse OK (${report.warnCount} warning${report.warnCount === 1 ? "" : "s"})`
				: "AgentPulse OK",
		);
	} else {
		lines.push(
			`AgentPulse has ${report.failCount} issue${report.failCount === 1 ? "" : "s"} — see above`,
		);
	}
	return lines.join("\n");
}

if (import.meta.main) {
	const report = await runDiagnostics();
	const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
	console.log(formatDiagnostics(report, { color }));
	process.exit(report.failCount > 0 ? 1 : 0);
}
