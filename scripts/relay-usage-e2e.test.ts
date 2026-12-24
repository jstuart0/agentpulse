/** Relay to table: the relay's reader against the real server app and database (AGEN-164, relay plan). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../src/server/db/__test_db.js";

const { config } = await import("../src/server/config.js");
const { initializeDatabase, getDb } = await import("../src/server/db/client.js");
const { sessions, sessionUsage } = await import("../src/server/db/schema/index.js");
const { app } = await import("../src/server/app.js");
const { createApiKey } = await import("../src/server/auth/api-key.js");
const { eq } = await import("drizzle-orm");

const SID = "3f76a76f-e943-483a-a782-3c77e9b8655a";
const originalDisableAuth = config.disableAuth;
let root: string;

beforeAll(async () => {
	await initializeDatabase();
	root = realpathSync(mkdtempSync(join(tmpdir(), "ap-relay-usage-e2e-")));
});
afterAll(async () => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	await getDb().delete(sessionUsage).where(eq(sessionUsage.sessionId, SID));
	await getDb().delete(sessions).where(eq(sessions.sessionId, SID));
	rmSync(root, { recursive: true, force: true });
});

describe("the relay to the table", () => {
	test("a startup session's transcript lands as rows; the sentinel is in none; a resend changes nothing", async () => {
		(config as Record<string, unknown>).disableAuth = false;
		const key = (await createApiKey("relay-usage", ["ingest", "observe"])).key;
		await getDb()
			.insert(sessions)
			.values({ sessionId: SID, agentType: "claude_code", cwd: "/work/project" })
			.onConflictDoNothing();
		const home = join(root, "home");
		const stateDir = join(root, "state");
		const projects = join(home, ".claude", "projects", "p");
		for (const d of [home, stateDir, projects]) mkdirSync(d, { recursive: true });
		const transcript = join(projects, `${SID}.jsonl`);
		writeFileSync(
			transcript,
			readFileSync(
				join(import.meta.dir, "../src/shared/__fixtures__/claude-transcript-2.1.319/usage.jsonl"),
				"utf-8",
			),
		);
		const R = await import("./relay.ts?module");
		const viaApp = (async (input: unknown, init?: RequestInit) => {
			const url = new URL(String(input));
			return app.request(`${url.pathname}${url.search}`, init as RequestInit);
		}) as unknown as typeof fetch;
		const ctx = R.createRelayContext(
			{
				remoteUrl: "http://srv.invalid",
				apiKey: key,
				port: 0,
				codexNamePolicy: "codex",
				stateDir,
				configPath: null,
			},
			{
				env: { HOME: home },
				scriptPath: join(import.meta.dir, "relay.ts"),
				log: () => {},
				fetch: viaApp,
				accountHome: () => home,
			} as never,
		);
		await R.checkCapabilitiesTick(ctx);
		const hook = (event: string, extra = {}) => ({
			hook_event_name: event,
			session_id: SID,
			transcript_path: transcript,
			cwd: "/work/project",
			...extra,
		});
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		await R.noteUsageHook(ctx, hook("SessionEnd"));
		const rows = await getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, SID));
		const opus = rows.find((r) => r.model === "claude-opus-5");
		expect(rows.length).toBe(2);
		expect(opus).toMatchObject({
			inputTokens: 10,
			outputTokens: 90,
			cacheWrite5mTokens: 2000,
			cacheWrite1hTokens: 500,
			source: "claude_relay",
		});
		expect(JSON.stringify(rows)).not.toContain("AP_SENTINEL");
		ctx.state.usage.sessions.get(SID)!.acked = "[]";
		await R.postUsage(ctx, SID);
		const again = await getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, SID));
		expect(again.map((r) => r.outputTokens).sort()).toEqual(rows.map((r) => r.outputTokens).sort());
	});
});
