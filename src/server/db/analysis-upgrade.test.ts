/**
 * Upgrade path of the analysis migrations (AGEN-165, AGEN-166): a database migrated through `0025_session_usage` and
 * holding rows gets `0026_analysis_reports` and `0027_analysis_worklog` applied, and every row survives. The work-log
 * step is taken separately, over a run row written under the reports step, so the column defaults are proved on
 * existing data. The edit tables are a third step, over a work-log run written under 0027. SQLite always; Postgres on a throwaway database of its own (the shared test database is left alone).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./__test_db.js";
import { describePostgresOnly } from "../test-utils/backend.js";

const ROOT = resolve(import.meta.dir, "../../../drizzle");
const TMP = mkdtempSync(join(tmpdir(), "ap-analysis-upgrade-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const BASE_TAG = "0025_session_usage";
const REPORTS_TAG = "0026_analysis_reports";
const WORKLOG_TAG = "0027_analysis_worklog";
const LOG_RUN =
	"INSERT INTO ai_analysis_runs (id, status, subject, cap_date, time_from, time_to, created_at, updated_at, kind, worklog_date) VALUES ('log-1', 'succeeded', 'user:u1', '2026-12-23', '2026-12-22', '2026-12-23', '2026-12-23 12:00:00', '2026-12-23 12:00:00', 'worklog', '2026-12-22')";

type Entry = { idx: number; tag: string };
type Journal = { entries: Entry[] } & Record<string, unknown>;

/** A migrations folder holding the journal entries up to and including `lastTag`. */
function folderThrough(dialect: "sqlite" | "postgres", lastTag: string, name: string): string {
	const full = JSON.parse(
		readFileSync(join(ROOT, dialect, "meta/_journal.json"), "utf8"),
	) as Journal;
	const last = full.entries.find((e) => e.tag === lastTag);
	if (!last) throw new Error(`no journal entry ${lastTag}`);
	const keep = full.entries.filter((e) => e.idx <= last.idx);
	const dir = join(TMP, name);
	mkdirSync(join(dir, "meta"), { recursive: true });
	for (const e of keep) cpSync(join(ROOT, dialect, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify({ ...full, entries: keep }));
	return dir;
}

describe("SQLite upgrade: 0025 to 0026 to 0027 keeps the data", () => {
	test("rows written under 0025 survive 0026, and a run written under 0026 gets the work-log defaults in 0027", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = new Database(join(TMP, "upgrade.db"));
		db.exec("PRAGMA foreign_keys = ON;");

		migrate(drizzle(db), { migrationsFolder: folderThrough("sqlite", BASE_TAG, "mig-25") });
		const tableNow = (name: string) =>
			db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = ?").get(name);
		expect(tableNow("analysis_consents")).toBeNull();
		expect(tableNow("ai_analysis_runs")).toBeNull();

		db.exec(
			"INSERT INTO sessions (id, session_id, agent_type, owner_user_id) VALUES ('i1', 'up-1', 'codex_cli', 'u1'), ('i2', 'up-2', 'claude_code', 'u1')",
		);
		db.exec(
			"INSERT INTO events (session_id, event_type, raw_payload) VALUES ('up-1', 'Stop', '{}'), ('up-2', 'Stop', '{}')",
		);
		db.exec(
			"INSERT INTO session_usage (session_id, model, run_key, source, updated_at) VALUES ('up-1', 'm', 'thread', 'codex_observer', '2026-12-23 10:00:00')",
		);
		const before = {
			sessions: db.prepare("SELECT * FROM sessions ORDER BY session_id").all(),
			events: db.prepare("SELECT * FROM events ORDER BY id").all(),
			usage: db.prepare("SELECT * FROM session_usage ORDER BY session_id, model").all(),
		};
		expect(before.sessions).toHaveLength(2);

		migrate(drizzle(db), { migrationsFolder: folderThrough("sqlite", REPORTS_TAG, "mig-26") });
		expect(db.prepare("SELECT * FROM sessions ORDER BY session_id").all()).toEqual(before.sessions);
		expect(db.prepare("SELECT * FROM events ORDER BY id").all()).toEqual(before.events);
		expect(db.prepare("SELECT * FROM session_usage ORDER BY session_id, model").all()).toEqual(
			before.usage,
		);
		expect(tableNow("analysis_consents")).not.toBeNull();
		expect(tableNow("analysis_worklog_settings")).toBeNull();

		// The reports step works on the migrated data: a consent, the owner trigger, a run, its session link.
		db.exec(
			"INSERT INTO analysis_consents (session_id, granted_for_owner_id, granted_by_user_id, granted_at) VALUES ('up-1', 'u1', 'u1', '2026-12-23 10:00:00')",
		);
		db.exec("UPDATE sessions SET owner_user_id = 'u2' WHERE session_id = 'up-1'");
		expect(db.prepare("SELECT count(*) AS n FROM analysis_consents").get()).toEqual({ n: 0 });
		db.exec(
			"INSERT INTO ai_analysis_runs (id, status, subject, cap_date, time_from, time_to, created_at, updated_at) VALUES ('run-1', 'succeeded', 'user:u1', '2026-12-23', '2026-12-22', '2026-12-23', '2026-12-23 11:00:00', '2026-12-23 11:00:00')",
		);
		db.exec(
			"INSERT INTO ai_analysis_run_sessions (run_id, session_id, ordinal, included) VALUES ('run-1', 'up-2', 0, 1)",
		);

		migrate(drizzle(db), { migrationsFolder: folderThrough("sqlite", WORKLOG_TAG, "mig-27") });
		expect(tableNow("analysis_worklog_edits")).toBeNull();
		db.exec(LOG_RUN);

		migrate(drizzle(db), { migrationsFolder: join(ROOT, "sqlite") });
		expect(db.prepare("SELECT * FROM sessions ORDER BY session_id").all()).toEqual([
			{ ...(before.sessions[0] as object), owner_user_id: "u2" },
			before.sessions[1],
		]);
		expect(db.prepare("SELECT * FROM events ORDER BY id").all()).toEqual(before.events);
		const run = db.prepare("SELECT * FROM ai_analysis_runs WHERE id = 'run-1'").get() as Record<
			string,
			unknown
		>;
		expect(run.status).toBe("succeeded");
		expect(run.subject).toBe("user:u1");
		expect(run.kind).toBe("report");
		expect(run.priority).toBe(1);
		expect(run.no_sessions).toBe(0);
		expect(run.schedule_key).toBeNull();
		expect(run.worklog_date).toBeNull();
		expect(
			db.prepare("SELECT kind, last_edit_version FROM ai_analysis_runs WHERE id = 'log-1'").get(),
		).toEqual({ kind: "worklog", last_edit_version: 0 });
		expect(tableNow("analysis_worklog_edits")).not.toBeNull();
		expect(tableNow("analysis_worklog_standing")).not.toBeNull();
		expect(db.prepare("SELECT count(*) AS n FROM ai_analysis_run_sessions").get()).toEqual({
			n: 1,
		});
		expect(tableNow("analysis_worklog_settings")).not.toBeNull();
		expect(tableNow("analysis_worklog_zones")).not.toBeNull();

		// Deleting the session still cascades to its consent after both steps.
		db.exec(
			"INSERT INTO analysis_consents (session_id, granted_for_owner_id, granted_by_user_id, granted_at) VALUES ('up-2', 'u1', 'u1', '2026-12-23 10:00:00')",
		);
		db.exec("DELETE FROM events WHERE session_id = 'up-2'");
		db.exec("DELETE FROM sessions WHERE session_id = 'up-2'");
		expect(db.prepare("SELECT count(*) AS n FROM analysis_consents").get()).toEqual({ n: 0 });
		db.close();
	});
});

describePostgresOnly("Postgres upgrade: 0025 to 0026 to 0027 keeps the data", () => {
	test("rows written under 0025 survive both steps, on a database of its own", async () => {
		const { default: postgres } = await import("postgres");
		const { drizzle } = await import("drizzle-orm/postgres-js");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");
		const base = process.env.AGENTPULSE_TEST_PG_URL ?? process.env.DATABASE_URL;
		if (!base) throw new Error("AGENTPULSE_TEST_PG_URL is required");
		const dbName = `ap_upgrade_${process.pid}_${Date.now()}`;
		const admin = postgres(base, { max: 1 });
		await admin.unsafe(`CREATE DATABASE ${dbName}`);
		const url = new URL(base);
		url.pathname = `/${dbName}`;
		const client = postgres(url.toString(), { max: 1, onnotice: () => {} });
		try {
			const db = drizzle(client);
			await migrate(db, { migrationsFolder: folderThrough("postgres", BASE_TAG, "pg-25") });
			const exists = async (name: string) =>
				(
					await client.unsafe(
						`SELECT 1 FROM information_schema.tables WHERE table_name = '${name}'`,
					)
				).length > 0;
			expect(await exists("analysis_consents")).toBe(false);

			await client.unsafe(
				"INSERT INTO sessions (id, session_id, agent_type, owner_user_id) VALUES ('i1', 'up-1', 'codex_cli', 'u1'), ('i2', 'up-2', 'claude_code', 'u1')",
			);
			await client.unsafe(
				"INSERT INTO events (session_id, event_type, raw_payload) VALUES ('up-1', 'Stop', '{}'), ('up-2', 'Stop', '{}')",
			);
			const snapshot = async () => ({
				sessions: await client.unsafe("SELECT * FROM sessions ORDER BY session_id"),
				events: await client.unsafe("SELECT * FROM events ORDER BY id"),
			});
			const before = await snapshot();
			expect(before.sessions).toHaveLength(2);

			await migrate(db, { migrationsFolder: folderThrough("postgres", REPORTS_TAG, "pg-26") });
			expect(await snapshot()).toEqual(before);
			expect(await exists("analysis_consents")).toBe(true);
			expect(await exists("analysis_worklog_settings")).toBe(false);
			await client.unsafe(
				"INSERT INTO analysis_consents (session_id, granted_for_owner_id, granted_by_user_id, granted_at) VALUES ('up-1', 'u1', 'u1', '2026-12-23 10:00:00')",
			);
			await client.unsafe("UPDATE sessions SET owner_user_id = 'u2' WHERE session_id = 'up-1'");
			expect(
				Number((await client.unsafe("SELECT count(*) AS n FROM analysis_consents"))[0]?.n),
			).toBe(0);
			await client.unsafe(
				"INSERT INTO ai_analysis_runs (id, status, subject, cap_date, time_from, time_to, created_at, updated_at) VALUES ('run-1', 'succeeded', 'user:u1', '2026-12-23', '2026-12-22', '2026-12-23', '2026-12-23 11:00:00', '2026-12-23 11:00:00')",
			);

			await migrate(db, { migrationsFolder: folderThrough("postgres", WORKLOG_TAG, "pg-27") });
			expect(await exists("analysis_worklog_edits")).toBe(false);
			await client.unsafe(LOG_RUN);

			await migrate(db, { migrationsFolder: join(ROOT, "postgres") });
			const after = await snapshot();
			expect(after.events).toEqual(before.events);
			expect(after.sessions.map((s) => s.session_id)).toEqual(["up-1", "up-2"]);
			expect(after.sessions.map((s) => s.owner_user_id)).toEqual(["u2", "u1"]);
			const run = (await client.unsafe("SELECT * FROM ai_analysis_runs WHERE id = 'run-1'"))[0];
			expect(run?.status).toBe("succeeded");
			expect(run?.kind).toBe("report");
			expect(Number(run?.priority)).toBe(1);
			expect(run?.no_sessions).toBe(false);
			expect(run?.schedule_key).toBeNull();
			expect(await exists("analysis_worklog_settings")).toBe(true);
			expect(await exists("analysis_worklog_zones")).toBe(true);
			const log = (
				await client.unsafe(
					"SELECT kind, last_edit_version FROM ai_analysis_runs WHERE id = 'log-1'",
				)
			)[0];
			expect(log?.kind).toBe("worklog");
			expect(Number(log?.last_edit_version)).toBe(0);
			expect(await exists("analysis_worklog_edits")).toBe(true);
			expect(await exists("analysis_worklog_standing")).toBe(true);
		} finally {
			await client.end({ timeout: 5 });
			await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
			await admin.end({ timeout: 5 });
		}
	});
});
