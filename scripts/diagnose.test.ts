import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDiagnostics, runDiagnostics } from "./diagnose.js";

function encryptForTest(plaintext: string, secretsKey: string): string {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const key = scryptSync(secretsKey, salt, 32);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const authTag = cipher.getAuthTag();
	return Buffer.concat([salt, iv, authTag, encrypted]).toString("base64");
}

function createFixtureDb(dir: string): string {
	const dbPath = join(dir, "agentpulse.db");
	const db = new Database(dbPath);
	db.exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY);
		CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT);
		CREATE TABLE api_keys (id TEXT PRIMARY KEY);
		CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE supervisors (
			id TEXT PRIMARY KEY,
			host_name TEXT NOT NULL,
			last_heartbeat_at TEXT NOT NULL,
			heartbeat_lease_expires_at TEXT NOT NULL,
			enrollment_state TEXT NOT NULL
		);
		CREATE TABLE llm_providers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			model TEXT NOT NULL,
			base_url TEXT,
			credential_ciphertext TEXT NOT NULL,
			is_default INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE notification_channels (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			status TEXT NOT NULL
		);
		CREATE TABLE ai_watcher_runs (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			status TEXT NOT NULL,
			lease_expires_at TEXT
		);
	`);
	db.close();
	return dbPath;
}

describe("scripts/diagnose", () => {
	test("reports AgentPulse OK on a healthy read-only instance without mutating the DB", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ap-diagnose-ok-"));
		const secretsKey = "test-secrets-key-0123456789";
		const nowMs = Date.parse("2026-10-01T12:00:00.000Z");
		try {
			const dbPath = createFixtureDb(dir);
			const db = new Database(dbPath);
			db.exec("INSERT INTO sessions (id) VALUES ('s1'), ('s2')");
			db.exec("INSERT INTO events (id) VALUES (1), (2), (3)");
			db.exec("INSERT INTO api_keys (id) VALUES ('k1')");
			db.prepare(
				"INSERT INTO supervisors (id, host_name, last_heartbeat_at, heartbeat_lease_expires_at, enrollment_state) VALUES (?, ?, ?, ?, ?)",
			).run("sup-1", "devbox", "2026-10-01T11:59:30.000Z", "2026-10-01T12:01:30.000Z", "active");
			db.prepare(
				"INSERT INTO llm_providers (id, name, kind, model, base_url, credential_ciphertext, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)",
			).run(
				"prov-1",
				"OpenAI",
				"openai",
				"gpt-4o-mini",
				"https://api.openai.com/v1",
				encryptForTest("sk-test-secret", secretsKey),
				1,
			);
			db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
				"telegram:credentials",
				JSON.stringify({
					botTokenCiphertext: encryptForTest("123:ABC", secretsKey),
					webhookSecretCiphertext: encryptForTest("wh-secret", secretsKey),
					deliveryMode: "webhook",
				}),
			);
			db.prepare("INSERT INTO notification_channels (id, kind, status) VALUES (?, ?, ?)").run(
				"ch-1",
				"telegram",
				"verified",
			);
			db.prepare(
				"INSERT INTO ai_watcher_runs (id, session_id, status, lease_expires_at) VALUES (?, ?, ?, ?)",
			).run("run-1", "s1", "running", "2026-10-01T12:05:00.000Z");
			db.close();

			// Make DB file read-only at the OS level to prove zero mutations occur.
			chmodSync(dbPath, 0o444);
			const mtimeBefore = statSync(dbPath).mtimeMs;

			const report = await runDiagnostics({
				env: {
					SQLITE_PATH: dbPath,
					DISABLE_AUTH: "false",
					AGENTPULSE_AI_ENABLED: "true",
					AGENTPULSE_SECRETS_KEY: secretsKey,
				},
				nowMs,
				probeModels: async (input) => {
					expect(input.kind).toBe("openai");
					expect(input.apiKey).toBe("sk-test-secret");
					return { ok: true, models: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }] };
				},
				probeTelegramWebhook: async (token) => {
					expect(token).toBe("123:ABC");
					return { ok: true, url: "https://example.com/hook", pendingUpdateCount: 0 };
				},
			});

			expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
			expect(report.failCount).toBe(0);
			expect(report.warnCount).toBe(0);
			const output = formatDiagnostics(report);
			expect(output).toContain("sessions=2, events=3, api_keys=1");
			expect(output).toContain("1/1 active (stale=0, revoked=0, latest heartbeat 30s ago)");
			expect(output).toContain("reachable (2 models, configured=gpt-4o-mini)");
			expect(output).toContain("source=db, mode=webhook, url=https://example.com/hook");
			expect(output).toContain("queued=0, running=1, stuck_sessions=0");
			expect(output).toContain("AgentPulse OK");
			expect(output).not.toContain("sk-test-secret");
			expect(output).not.toContain("123:ABC");
		} finally {
			try {
				chmodSync(join(dir, "agentpulse.db"), 0o644);
			} catch {
				// ignore if missing
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("flags unreachable LLM provider, stuck AI watcher sessions, and missing secrets key", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ap-diagnose-fail-"));
		const secretsKey = "test-secrets-key-0123456789";
		const nowMs = Date.parse("2026-10-01T12:00:00.000Z");
		try {
			const dbPath = createFixtureDb(dir);
			const db = new Database(dbPath);
			db.prepare(
				"INSERT INTO supervisors (id, host_name, last_heartbeat_at, heartbeat_lease_expires_at, enrollment_state) VALUES (?, ?, ?, ?, ?)",
			).run(
				"sup-stale",
				"oldbox",
				"2026-10-01T11:00:00.000Z",
				"2026-10-01T11:01:30.000Z",
				"active",
			);
			db.prepare(
				"INSERT INTO llm_providers (id, name, kind, model, base_url, credential_ciphertext, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)",
			).run(
				"prov-down",
				"Anthropic",
				"anthropic",
				"claude-sonnet-4-5",
				null,
				encryptForTest("sk-ant-secret", secretsKey),
				1,
			);
			db.prepare(
				"INSERT INTO ai_watcher_runs (id, session_id, status, lease_expires_at) VALUES (?, ?, ?, ?)",
			).run("run-queued", "s1", "queued", null);
			db.prepare(
				"INSERT INTO ai_watcher_runs (id, session_id, status, lease_expires_at) VALUES (?, ?, ?, ?)",
			).run("run-stuck", "s2", "running", "2026-10-01T11:50:00.000Z");
			db.close();

			const report = await runDiagnostics({
				env: {
					SQLITE_PATH: dbPath,
					DISABLE_AUTH: "true",
					AGENTPULSE_AI_ENABLED: "true",
					AGENTPULSE_SECRETS_KEY: secretsKey,
				},
				nowMs,
				probeModels: async () => ({ ok: false, error: "HTTP 401: Unauthorized", status: 401 }),
			});

			expect(report.failCount).toBe(2);
			expect(report.warnCount).toBe(2);
			const output = formatDiagnostics(report);
			expect(output).toContain("✗ Anthropic (anthropic): unreachable: HTTP 401: Unauthorized");
			expect(output).toContain("✗ Watcher queue: queued=1, running=1, stuck_sessions=1");
			expect(output).toContain("! Active supervisors: 0/1 active (stale=1");
			expect(output).toContain("AgentPulse has 2 issues — see above");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("exits 1 when SQLite database file is missing without creating it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ap-diagnose-missing-"));
		const missingPath = join(dir, "does-not-exist.db");
		try {
			const proc = Bun.spawnSync([process.execPath, "scripts/diagnose.ts"], {
				cwd: join(import.meta.dir, ".."),
				env: {
					PATH: process.env.PATH ?? "",
					SQLITE_PATH: missingPath,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(proc.exitCode).toBe(1);
			expect(proc.stdout.toString()).toContain("SQLite database file not found");
			expect(proc.stdout.toString()).toContain("AgentPulse has 1 issue — see above");
			expect(() => statSync(missingPath)).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reports Telegram polling mode with last poll age and webhook conflict warning", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ap-diagnose-poll-"));
		const secretsKey = "test-secrets-key-0123456789";
		const nowMs = Date.parse("2026-10-01T12:00:00.000Z");
		try {
			const dbPath = createFixtureDb(dir);
			const db = new Database(dbPath);
			db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
				"telegram:credentials",
				JSON.stringify({
					botTokenCiphertext: encryptForTest("123:POLL", secretsKey),
					deliveryMode: "polling",
				}),
			);
			db.close();

			const report = await runDiagnostics({
				env: {
					SQLITE_PATH: dbPath,
					AGENTPULSE_AI_ENABLED: "false",
					AGENTPULSE_SECRETS_KEY: secretsKey,
				},
				nowMs,
				probeTelegramWebhook: async () => ({
					ok: true,
					url: "https://stale.example.com/webhook",
					pendingUpdateCount: 3,
				}),
				readPollerStatus: () => ({
					running: true,
					lastPollAt: "2026-10-01T11:58:00.000Z",
					lastError: null,
				}),
			});

			expect(report.failCount).toBe(0);
			expect(report.warnCount).toBe(1);
			const output = formatDiagnostics(report);
			expect(output).toContain("mode=polling, last_poll=2m ago, pending=3");
			expect(output).toContain("webhook_still_set=https://stale.example.com/webhook");
			expect(output).toContain("AgentPulse OK (1 warning)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
