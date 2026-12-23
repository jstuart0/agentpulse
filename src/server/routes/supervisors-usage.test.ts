/** `POST /supervisors/:id/managed-sessions/:sessionId/usage` over the real app (AGEN-164, managed plan). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { deleteAllSupervisors } from "../services/__test_supervisors.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import { clearInstanceSettings } from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { createApiKey } = await import("../auth/api-key.js");
const harness = await import("../test-utils/codex-approvals-harness.js");
const svc = await import("../services/session-usage.js");
const { resetUsageCountersForTest } = await import("../services/session-usage-counters.js");

const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());
const used: string[] = [];
const hostIds: string[] = [];
async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	svc._setBeforeUsageTransactionHookForTest(null);
	svc._setAfterRecheckHookForTest(null);
	resetUsageCountersForTest();
	for (const id of used) await getDb().delete(sessionUsage).where(eq(sessionUsage.sessionId, id));
	await harness.cleanApprovalFixtures(used.splice(0), hostIds.splice(0));
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset);
afterEach(reset);
afterAll(async () => {
	await reset();
	await deleteAllSupervisors();
});

type Host = { id: string; token: string };
let manageKey: string;
async function enroll(name: string): Promise<Host> {
	const enrolled = await app.request("/api/v1/admin/supervisors/enroll", {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${manageKey}` },
		body: JSON.stringify({ name }),
	});
	const { token: enrollmentToken } = (await enrolled.json()) as { token: string };
	const registered = await app.request("/api/v1/supervisors/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			hostName: name,
			enrollmentToken,
			platform: "linux",
			arch: "x64",
			version: "1.0.0",
			capabilities: {
				version: 1,
				agentTypes: ["claude_code"],
				launchModes: ["headless"],
				os: "linux",
				terminalSupport: [],
				features: [],
				executables: {},
			},
			trustedRoots: ["/tmp"],
		}),
	});
	const body = (await registered.json()) as {
		supervisor: { id: string };
		supervisorCredential: string;
		serverFeatures?: string[];
	};
	expect(body.serverFeatures).toContain("session_usage");
	return { id: body.supervisor.id, token: body.supervisorCredential };
}

let n = 0;
async function session(host: Host, kind: "headless" | "fork" | "codex") {
	n++;
	const sessionId = `mu-${kind}-${n}-${crypto.randomUUID().slice(0, 6)}`;
	used.push(sessionId);
	await harness.seedApprovalSession({
		sessionId,
		supervisorId: host.id,
		agentType: kind === "codex" ? "codex_cli" : "claude_code",
	});
	if (kind === "fork") {
		const { launchRequests } = await import("../db/schema/index.js");
		await getDb()
			.update(launchRequests)
			.set({ metadata: { boundObservedSession: true } })
			.where(eq(launchRequests.launchCorrelationId, sessionId));
		await getDb()
			.update(sessions)
			.set({ metadata: { forkedFromSessionId: "orig" } })
			.where(eq(sessions.sessionId, sessionId));
	}
	return sessionId;
}

const entry = (over: Record<string, unknown> = {}) => ({
	model: "claude-haiku-5-5",
	runKey: "act-1",
	input: 100,
	cachedInput: 10,
	output: 20,
	...over,
});
const report = (agent: string, merge: string, models: unknown[], accounting = "anthropic") => ({
	v: 1,
	agent,
	accounting,
	merge,
	models,
});
const post = (
	host: Host,
	sessionId: string,
	usage: unknown,
	headers: Record<string, string> = {},
	sid = sessionId,
) =>
	app.request(`/api/v1/supervisors/${host.id}/managed-sessions/${sessionId}/usage`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-AgentPulse-Supervisor-Token": host.token,
			...headers,
		},
		body: typeof usage === "string" ? usage : JSON.stringify({ session_id: sid, usage }),
	});
const rows = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

describe("the route", () => {
	let host: Host;
	let other: Host;
	beforeEach(async () => {
		(config as Record<string, unknown>).disableAuth = false;
		manageKey = (await createApiKey("mu-manage", ["manage"])).key;
		host = await enroll("mu-host");
		other = await enroll("mu-other");
	});

	test("a headless prompt is additive under the server's own source; the answer is {recorded}", async () => {
		const id = await session(host, "headless");
		const res = await post(host, id, report("claude_code", "additive", [entry()]));
		expect(res.status).toBe(201);
		expect(Object.keys((await res.json()) as object)).toEqual(["recorded"]);
		const [row] = await rows(id);
		expect(row?.source).toBe("claude_headless");
		expect(row?.model).toBe("claude-haiku-5-5");
		await post(host, id, report("claude_code", "additive", [entry()]));
		expect((await rows(id)).length).toBe(1);
		expect((await rows(id))[0]?.inputTokens).toBe(100);
		expect((await rows(id))[0]?.cacheReadTokens).toBe(10);
	});

	test("a fork is cumulative under claude_stream; a codex launch under codex_managed", async () => {
		const fork = await session(host, "fork");
		expect(
			(await post(host, fork, report("claude_code", "cumulative", [entry({ runKey: "epoch-1" })])))
				.status,
		).toBe(201);
		expect((await rows(fork))[0]?.source).toBe("claude_stream");
		const codex = await session(host, "codex");
		const res = await post(
			host,
			codex,
			report("codex_cli", "cumulative", [entry({ model: "gpt-5.5", runKey: "thread" })], "openai"),
		);
		expect(res.status).toBe(201);
		expect((await rows(codex))[0]?.source).toBe("codex_managed");
	});

	test("another host's session is 403 session_not_owned and stores nothing", async () => {
		const id = await session(host, "headless");
		const res = await post(other, id, report("claude_code", "additive", [entry()]));
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "session_not_owned" });
		expect((await rows(id)).length).toBe(0);
	});

	test("an owner that changes between the route's check and the write writes nothing", async () => {
		const id = await session(host, "headless");
		svc._setBeforeUsageTransactionHookForTest(async () => {
			const { launchRequests, managedSessions } = await import("../db/schema/index.js");
			await getDb()
				.update(launchRequests)
				.set({ claimedBySupervisorId: other.id })
				.where(eq(launchRequests.launchCorrelationId, id));
			await getDb()
				.update(managedSessions)
				.set({ supervisorId: other.id })
				.where(eq(managedSessions.sessionId, id));
		});
		const res = await post(host, id, report("claude_code", "additive", [entry()]));
		expect(res.status).toBe(403);
		expect((await rows(id)).length).toBe(0);
	});

	test("agent_mismatch against the launch type, whatever the session row says", async () => {
		const id = await session(host, "headless");
		await getDb()
			.update(sessions)
			.set({ agentType: "codex_cli" })
			.where(eq(sessions.sessionId, id));
		const res = await post(
			host,
			id,
			report("codex_cli", "cumulative", [entry({ model: "gpt-5.5", runKey: "thread" })], "openai"),
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "agent_mismatch" });
	});

	test("a merge that doesn't match the source, a bad body and a mismatched session id are invalid_body", async () => {
		const id = await session(host, "headless");
		expect((await post(host, id, report("claude_code", "cumulative", [entry()]))).status).toBe(400);
		expect((await post(host, id, "not json")).status).toBe(400);
		expect(
			(await post(host, id, report("claude_code", "additive", [entry()]), {}, "someone-else"))
				.status,
		).toBe(400);
		expect((await rows(id)).length).toBe(0);
	});

	test("16 KiB is the body limit (413) and the 121st post a minute is 429 with Retry-After", async () => {
		const id = await session(host, "headless");
		expect((await post(host, id, "x".repeat(16 * 1024 + 1))).status).toBe(413);
		const h = await enroll("mu-limit");
		const sid = await session(h, "headless");
		let throttled: Response | null = null;
		for (let i = 0; i < 125; i++) {
			const res = await post(h, sid, "not json");
			if (res.status === 429) {
				throttled = res;
				expect(i).toBe(120);
				break;
			}
		}
		expect(throttled?.headers.get("Retry-After")).toBeTruthy();
	}, 60_000);

	test("every managed write deletes claude_relay rows written since the previous one", async () => {
		const id = await session(host, "fork");
		const ok = () =>
			post(host, id, report("claude_code", "cumulative", [entry({ runKey: "epoch-1" })]));
		expect((await ok()).status).toBe(201);
		await getDb().insert(sessionUsage).values({
			sessionId: id,
			model: "claude-relay-model",
			runKey: "r1",
			source: "claude_relay",
			inputTokens: 5,
			updatedAt: "2026-12-23 00:00:00",
		});
		expect((await rows(id)).length).toBe(2);
		expect((await ok()).status).toBe(201);
		expect((await rows(id)).map((r) => r.source)).toEqual(["claude_stream"]);
	});

	test("a bad credential is refused before anything is read", async () => {
		const id = await session(host, "headless");
		const res = await app.request(`/api/v1/supervisors/${host.id}/managed-sessions/${id}/usage`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect([401, 403]).toContain(res.status);
	});
});
