/** A real result frame to stored rows, through the supervisor's own mapper and the real route (AGEN-164). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { claudeUsageBody } from "../../supervisor/providers/claude-usage.js";
import { deleteAllSupervisors } from "../services/__test_supervisors.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessionUsage, sessionUsageRuns } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { createApiKey } = await import("../auth/api-key.js");
const harness = await import("../test-utils/codex-approvals-harness.js");

const SENTINEL = "AP_SENTINEL_PROMPT_7f3a";
const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());
const used: string[] = [];
const hostIds: string[] = [];
async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	for (const id of used) {
		await getDb().delete(sessionUsage).where(eq(sessionUsage.sessionId, id));
		await getDb().delete(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id));
	}
	await harness.cleanApprovalFixtures(used.splice(0), hostIds.splice(0));
	await resetIdentityState();
}
beforeEach(reset);
afterEach(reset);
afterAll(async () => {
	await reset();
	await deleteAllSupervisors();
});

const frame = (out: number) => ({
	type: "result",
	result: `${SENTINEL} the answer`,
	total_cost_usd: 1.25,
	modelUsage: {
		"claude-haiku-5-5": {
			inputTokens: 4,
			outputTokens: out,
			cacheReadInputTokens: 100,
			cacheCreationEphemeral5mInputTokens: 10,
			cacheCreationEphemeral1hInputTokens: 0,
			costUSD: 1.25,
		},
	},
});

async function host() {
	const key = (await createApiKey("e2e-manage", ["manage"])).key;
	const enrolled = await app.request("/api/v1/admin/supervisors/enroll", {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify({ name: "e2e-host" }),
	});
	const { token } = (await enrolled.json()) as { token: string };
	const reg = await app.request("/api/v1/supervisors/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			hostName: "e2e-host",
			enrollmentToken: token,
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
	const body = (await reg.json()) as { supervisor: { id: string }; supervisorCredential: string };
	return { id: body.supervisor.id, token: body.supervisorCredential };
}

describe("result frame to rows", () => {
	test("a headless result is added once; a replayed body is a no-op; no text reaches a row", async () => {
		(config as Record<string, unknown>).disableAuth = false;
		const h = await host();
		const sessionId = `e2e-usage-${crypto.randomUUID().slice(0, 8)}`;
		used.push(sessionId);
		hostIds.push(h.id);
		await harness.seedApprovalSession({ sessionId, supervisorId: h.id, agentType: "claude_code" });
		const body = claudeUsageBody(sessionId, frame(50), "additive", "run-aaa");
		expect(body).not.toBeNull();
		const send = () =>
			app.request(`/api/v1/supervisors/${h.id}/managed-sessions/${sessionId}/usage`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-AgentPulse-Supervisor-Token": h.token,
					"X-AgentPulse-Replay": "1",
				},
				body: JSON.stringify(body),
			});
		expect((await send()).status).toBe(201);
		expect((await send()).status).toBe(201);
		const rows = await getDb()
			.select()
			.from(sessionUsage)
			.where(eq(sessionUsage.sessionId, sessionId));
		expect(rows.length).toBe(1);
		expect(rows[0]?.outputTokens).toBe(50);
		expect(rows[0]?.source).toBe("claude_headless");
		expect(JSON.stringify(rows)).not.toContain(SENTINEL);
		// A second process adds its own totals.
		const second = claudeUsageBody(sessionId, frame(30), "additive", "run-bbb");
		await app.request(`/api/v1/supervisors/${h.id}/managed-sessions/${sessionId}/usage`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-AgentPulse-Supervisor-Token": h.token },
			body: JSON.stringify(second),
		});
		const after = await getDb()
			.select()
			.from(sessionUsage)
			.where(eq(sessionUsage.sessionId, sessionId));
		expect(after[0]?.outputTokens).toBe(80);
	});

	test("a stream result is max-merged under its run key: no receipts, a smaller later total changes nothing, no text", async () => {
		(config as Record<string, unknown>).disableAuth = false;
		const h = await host();
		const sessionId = `e2e-usage-${crypto.randomUUID().slice(0, 8)}`;
		used.push(sessionId);
		hostIds.push(h.id);
		await harness.seedApprovalSession({ sessionId, supervisorId: h.id, agentType: "claude_code" });
		const { launchRequests, sessions } = await import("../db/schema/index.js");
		await getDb()
			.update(launchRequests)
			.set({ metadata: { boundObservedSession: true } })
			.where(eq(launchRequests.launchCorrelationId, sessionId));
		await getDb()
			.update(sessions)
			.set({ metadata: { forkedFromSessionId: "orig" } })
			.where(eq(sessions.sessionId, sessionId));
		const send = (out: number) =>
			app.request(`/api/v1/supervisors/${h.id}/managed-sessions/${sessionId}/usage`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-AgentPulse-Supervisor-Token": h.token },
				body: JSON.stringify(claudeUsageBody(sessionId, frame(out), "cumulative", "proc-1")),
			});
		expect((await send(40)).status).toBe(201);
		expect((await send(90)).status).toBe(201);
		expect((await send(60)).status).toBe(201);
		const rows = await getDb()
			.select()
			.from(sessionUsage)
			.where(eq(sessionUsage.sessionId, sessionId));
		expect(rows.length).toBe(1);
		expect(rows[0]?.outputTokens).toBe(90);
		expect(rows[0]?.source).toBe("claude_stream");
		const receipts = await getDb()
			.select()
			.from(sessionUsageRuns)
			.where(eq(sessionUsageRuns.sessionId, sessionId));
		expect(receipts.length).toBe(0);
		expect(JSON.stringify([rows, receipts])).not.toContain(SENTINEL);
	});
});
