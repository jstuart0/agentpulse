/**
 * The races at the ingest route's seams (AGEN-164): a managed write that commits between the route's check and
 * the usage transaction, an ownership change in the same gap, and the Postgres-only fences (cross-family and an
 * owner change during the transaction). The relay side is the real route; the managed side is the writer.
 * Runs on SQLite in the default suite and on Postgres in the pre-merge workflow.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { parseUsageReport } from "../../shared/agent-usage.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { config } = await import("../config.js");
const { sessions, sessionUsage, sessionUsageRuns, managedSessions, launchRequests } = await import(
	"../db/schema/index.js"
);
const { app } = await import("../app.js");
const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
const svc = await import("../services/session-usage.js");
const { isCleanIngestName } = await import("../services/ingest-redaction.js");
const { _resetUsageLimitersForTest } = await import("./ingest.js");
const { resetUsageCountersForTest } = await import("../services/session-usage-counters.js");

beforeAll(async () => {
	await initializeDatabase();
	(await import("./health.js")).markDbReady();
});
afterAll(async () => {
	(await import("./health.js"))._resetDbReadyForTest(false);
});
async function reset() {
	svc._setBeforeUsageTransactionHookForTest(null);
	svc._setAfterRecheckHookForTest(null);
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessionUsage);
	await getDb().delete(sessionUsageRuns);
	await getDb().delete(managedSessions);
	await getDb().delete(launchRequests);
	await getDb().delete(sessions);
	_resetUsageLimitersForTest();
	resetUsageCountersForTest();
}
beforeEach(reset);
afterEach(reset);

const NOW = Date.now();
const pgTest = config.dialect === "postgres" ? test : test.skip;

function managedReport(agent: "codex_cli" | "claude_code", merge: "cumulative" | "additive") {
	const r = parseUsageReport(
		{
			v: 1,
			agent,
			accounting: agent === "claude_code" ? "anthropic" : "openai",
			merge,
			models: [
				{
					model: agent === "codex_cli" ? "gpt-5.5" : "claude-haiku-5-5",
					runKey: agent === "codex_cli" ? "thread" : "act-1",
					input: 7,
					output: 1,
				},
			],
		},
		NOW,
		isCleanIngestName,
	);
	if (!("report" in r)) throw new Error("refused");
	return r.report;
}
function post(key: string, sessionId: string, agent: "codex_cli" | "claude_code" = "codex_cli") {
	const h = bearerHeaders(key, { "Content-Type": "application/json" });
	h.set("X-AgentPulse-Origin", agent === "codex_cli" ? "codex-observer" : "claude-relay");
	return app.request("/api/v1/hooks/usage", {
		method: "POST",
		headers: h,
		body: JSON.stringify({
			session_id: sessionId,
			usage: {
				v: 1,
				agent,
				accounting: agent === "claude_code" ? "anthropic" : "openai",
				merge: "cumulative",
				models: [
					{
						model: agent === "codex_cli" ? "gpt-5.5" : "claude-haiku-5-5",
						runKey: "thread",
						input: 5,
						output: 1,
					},
				],
			},
		}),
	});
}
const rowsOf = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

describe("recheck catches an earlier commit", () => {
	test("200 rounds: a managed write committed after the route's check leaves one family, the managed one", async () => {
		const key = await seedKey("usage-race", ["ingest"]);
		const ROUNDS = 200;
		let relayStopped = 0;
		for (let i = 0; i < ROUNDS; i++) {
			const id = `race-${i}`;
			await getDb().insert(sessions).values({ sessionId: id, agentType: "codex_cli", cwd: "/w" });
			svc._setBeforeUsageTransactionHookForTest(async () => {
				svc._setBeforeUsageTransactionHookForTest(null);
				const { launchId } = await seedOwnedLaunch(id, "h", { agentType: "codex_cli" });
				await getDb()
					.insert(managedSessions)
					.values({ sessionId: id, launchRequestId: launchId, supervisorId: "h" });
				const mr = await svc.recordUsage({
					sessionId: id,
					source: "codex_managed",
					report: managedReport("codex_cli", "cumulative"),
					nowMs: NOW,
					attribution: { kind: "managed", supervisorId: "h" },
				});
				expect(mr.status).toBe("recorded");
			});
			_resetUsageLimitersForTest();
			const res = await post(key.key, id);
			expect(res.status).toBe(200);
			const rows = await rowsOf(id);
			if (rows.every((r) => r.source === "codex_managed") && rows.length > 0) relayStopped += 1;
			expect(rows.filter((r) => r.source === "codex_observer").length, `round ${i}`).toBe(0);
			svc._setBeforeUsageTransactionHookForTest(null);
		}
		expect(relayStopped).toBe(ROUNDS);
	}, 120_000);
});

describe("an ownership change before the transaction", () => {
	test("team mode: member B's write for an unowned session finds owner A and stores nothing (retry:true)", async () => {
		await setStoredMode("team");
		const a = await seedLocalUser("race-owner-a");
		const b = await seedLocalUser("race-member-b");
		const key = await seedKey("usage-b", ["ingest"], b.id);
		const id = "team-gap";
		await getDb()
			.insert(sessions)
			.values({ sessionId: id, agentType: "codex_cli", cwd: "/w", ingestKeyId: key.id });
		svc._setBeforeUsageTransactionHookForTest(async () => {
			await getDb().update(sessions).set({ ownerUserId: a.id }).where(eq(sessions.sessionId, id));
		});
		const res = await post(key.key, id);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, recorded: 0, retry: true });
		expect((await rowsOf(id)).length).toBe(0);
	});
});

describe("Postgres fences during the transaction", () => {
	pgTest(
		"an owner change started while a usage write is held waits behind it (pending after 500 ms)",
		async () => {
			const id = "pg-owner";
			await getDb().insert(sessions).values({ sessionId: id, agentType: "codex_cli", cwd: "/w" });
			const key = await seedKey("usage-pg-owner", ["ingest"]);
			let ownerChange: Promise<unknown> | null = null;
			let ownerSettled = false;
			const seen: { pendingAt500: boolean | null } = { pendingAt500: null };
			svc._setAfterRecheckHookForTest(async () => {
				ownerChange = Promise.resolve(
					getDb()
						.update(sessions)
						.set({ ownerUserId: "someone" })
						.where(eq(sessions.sessionId, id)),
				).then(() => {
					ownerSettled = true;
				});
				await new Promise((r) => setTimeout(r, 700));
				seen.pendingAt500 = !ownerSettled;
			});
			const res = await post(key.key, id);
			await ownerChange;
			expect(res.status).toBe(200);
			expect(seen.pendingAt500).toBe(true);
			expect((await rowsOf(id)).length).toBe(1);
		},
	);
	pgTest(
		"a managed write started while a relay write is held waits for it, then supersedes its rows",
		async () => {
			const id = "pg-cross";
			await getDb().insert(sessions).values({ sessionId: id, agentType: "claude_code", cwd: "/w" });
			await getDb()
				.insert(managedSessions)
				.values({ sessionId: id, launchRequestId: "l-x", supervisorId: "h" });
			let managed: Promise<unknown> | null = null;
			let managedSettled = false;
			const seen: { pendingAt500: boolean | null } = { pendingAt500: null };
			svc._setAfterRecheckHookForTest(async () => {
				svc._setAfterRecheckHookForTest(null);
				managed = svc
					.recordUsage({
						sessionId: id,
						source: "claude_stream",
						report: managedReport("claude_code", "cumulative"),
						nowMs: NOW,
						attribution: { kind: "managed", supervisorId: "h" },
					})
					.then(() => {
						managedSettled = true;
					});
				await new Promise((r) => setTimeout(r, 700));
				seen.pendingAt500 = !managedSettled;
			});
			// The relay write is a direct writer call here: the managed row would make the route refuse it.
			const relay = await svc.recordUsage({
				sessionId: id,
				source: "claude_relay",
				report: (() => {
					const r = parseUsageReport(
						{
							v: 1,
							agent: "claude_code",
							accounting: "anthropic",
							merge: "cumulative",
							models: [{ model: "claude-haiku-5-5", runKey: "thread", input: 5, output: 1 }],
						},
						NOW,
						isCleanIngestName,
					);
					if (!("report" in r)) throw new Error("refused");
					return r.report;
				})(),
				nowMs: NOW,
				attribution: { kind: "managed", supervisorId: "h" },
			});
			await managed;
			expect(relay.status).toBe("recorded");
			expect(seen.pendingAt500).toBe(true);
			const rows = await rowsOf(id);
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every((r) => r.source === "claude_stream")).toBe(true);
		},
	);
});
