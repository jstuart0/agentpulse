/**
 * Analysis routes (AGEN-165) over the real app: who reads what, the gates, the limits, the human-only report body
 * and the metadata projection for keys. Real SQLite by default, Postgres under AGENTPULSE_TEST_BACKEND=postgres.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { enableAnalysis, resetAnalysisWorld } from "../test-utils/analysis-harness.js";
import { newRun, seedConsentedSession } from "../test-utils/analysis-runs-fixture.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import { captureLogs } from "../test-utils/summary-service-harness.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const schema = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const consent = await import("../services/ai/analysis/consent.js");
const store = await import("../services/ai/analysis/runs-store.js");
const limits = await import("../services/analysis-request-limit.js");
const worker = await import("../services/ai/analysis/worker.js");
const { seedConsented } = await import("../test-utils/analysis-harness.js");

const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());

async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	await worker.stopAnalysisWorker(50);
	await resetAnalysisWorld(null);
	await resetIdentityState();
	await clearInstanceSettings();
	limits._resetAnalysisLimitsForTest();
}
beforeEach(async () => {
	await reset();
	await enableAnalysis();
});
afterEach(reset);
afterAll(async () => {
	await reset();
});

const browser = async (userId: string) => {
	const headers = await cookieHeadersFor(userId);
	headers.set("Sec-Fetch-Site", "same-origin");
	return headers;
};
const json = (headers: Headers) => {
	const merged = new Headers(headers);
	merged.set("Content-Type", "application/json");
	return merged;
};
const window = () => ({
	from: new Date(Date.now() - 3_600_000).toISOString(),
	to: new Date(Date.now() + 3_600_000).toISOString(),
});
const post = (path: string, headers: Headers, body: unknown) =>
	app.request(`/api/v1/ai/analysis${path}`, {
		method: "POST",
		headers: json(headers),
		body: JSON.stringify(body),
	});
const get = (path: string, headers: Headers) =>
	app.request(`/api/v1/ai/analysis${path}`, { headers });
const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

async function team() {
	await setStoredMode("team");
	const a = await seedLocalUser("an-a");
	const b = await seedLocalUser("an-b");
	const admin = await seedLocalUser("an-admin", "admin");
	return { a, b, admin };
}

async function ownedRun(owner: { id: string }) {
	const s = await seedConsented({
		ownerUserId: owner.id,
		actor: { userId: owner.id, label: "user", role: "member", mode: "team" },
	});
	const id = await (await import("../test-utils/analysis-harness.js")).queueRun([s.sessionId], {
		userId: owner.id,
	});
	return { id, sessionId: s.sessionId };
}

describe("analysis routes", () => {
	test("member cannot read another member's run", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const other = await get(`/runs/${run.id}`, await browser(t.b.id));
		expect(other.status).toBe(404);
		expect(await errorOf(other)).toBe("run_not_found");
		const mine = await get(`/runs/${run.id}`, await browser(t.a.id));
		expect(mine.status).toBe(200);
		expect(((await mine.json()) as { kind: string }).kind).toBe("run");
		const list = (await (await get("/runs", await browser(t.b.id))).json()) as { runs: unknown[] };
		expect(list.runs).toEqual([]);
	});

	test("member cannot name another member's session in preview", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const res = await post("/preview", await browser(t.b.id), {
			sessionIds: [run.sessionId],
			...window(),
		});
		expect(res.status).toBe(404);
		expect(await errorOf(res)).toBe("session_not_found");
		const ok = await post("/preview", await browser(t.a.id), {
			sessionIds: [run.sessionId],
			...window(),
		});
		expect(ok.status).toBe(200);
		const preview = (await ok.json()) as {
			sessions: Array<{ consented: boolean; eventsInRange: number }>;
		};
		expect(preview.sessions[0]?.consented).toBe(true);
		expect(preview.sessions[0]?.eventsInRange).toBeGreaterThan(0);
	});

	test("admin reads every run", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const logs = captureLogs();
		try {
			const res = await get(`/runs/${run.id}`, await browser(t.admin.id));
			expect(res.status).toBe(200);
			await Bun.sleep(20);
			const audit = logs.lines.filter((l) => l.includes('"analysis_admin_read"'));
			expect(audit).toHaveLength(1);
			expect(audit[0]).toContain(run.id);
			expect(audit[0]).toContain(`user:${t.a.id}`);
			expect(audit[0]).not.toContain("Session");
			// Reading their own run writes none.
			logs.lines.length = 0;
			const own = await ownedRun(t.admin);
			await get(`/runs/${own.id}`, await browser(t.admin.id));
			await Bun.sleep(20);
			expect(logs.lines.filter((l) => l.includes('"analysis_admin_read"'))).toHaveLength(0);
		} finally {
			logs.restore();
		}
		const list = (await (await get("/runs", await browser(t.admin.id))).json()) as {
			runs: unknown[];
		};
		expect(list.runs).toHaveLength(2);
	});

	test("hidden run is a tombstone with no scope", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		await consent.withdrawConsent(run.sessionId);
		const res = await get(`/runs/${run.id}`, await browser(t.a.id));
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.kind).toBe("tombstone");
		for (const key of ["scope", "report", "coverage", "provenance", "excludedSessionIds"]) {
			expect(key in body).toBe(false);
		}
		const list = (await (await get("/runs", await browser(t.a.id))).json()) as {
			runs: Array<Record<string, unknown>>;
		};
		expect(list.runs[0]?.kind).toBe("tombstone");
		expect("scope" in (list.runs[0] ?? {})).toBe(false);
	});

	test("list response under 64 KB at limit 100", async () => {
		const user = await seedLocalUser("an-list");
		const ids: string[] = [];
		for (let i = 0; i < 8; i++) ids.push(await seedConsentedSession());
		const { runRow } = await import("../test-utils/analysis-runs-fixture.js");
		const first = await newRun({ userId: user.id, sessionIds: ids });
		if (!first.result.ok) throw new Error("fixture run refused");
		const base = await runRow(first.result.id);
		if (!base) throw new Error("fixture run missing");
		const rows = Array.from({ length: 99 }, (_, i) => ({
			...base,
			id: crypto.randomUUID(),
			status: "succeeded",
			activeSubject: null,
			createdAt: new Date(Date.now() - (i + 1) * 1000).toISOString(),
		}));
		await getDb().insert(schema.aiAnalysisRuns).values(rows);
		const res = await get("/runs?limit=100", await browser(user.id));
		const text = await res.text();
		expect((JSON.parse(text) as { runs: unknown[] }).runs).toHaveLength(100);
		expect(text.length).toBeLessThan(64 * 1024);
	});

	test("observe, respond and ingest keys are refused", async () => {
		const owner = await seedLocalUser("an-keys");
		const id = await seedConsentedSession();
		for (const scope of ["observe", "respond", "ingest"]) {
			const key = await seedKey(`an-${scope}`, [scope], owner.id);
			const headers = bearerHeaders(key.key);
			for (const path of ["/runs", "/sessions", "/runs/x"]) {
				expect((await get(path, headers)).status).toBe(403);
			}
			expect((await post("/runs", headers, { sessionIds: [id], ...window() })).status).toBe(403);
			expect((await post("/preview", headers, { sessionIds: [id], ...window() })).status).toBe(403);
		}
	});

	test("a run started with an owned key stops when that key is revoked over HTTP", async () => {
		const t = await team();
		const key = await seedKey("an-revoke", ["manage"], t.a.id);
		const s = await seedConsented({
			ownerUserId: t.a.id,
			actor: { userId: t.a.id, label: "user", role: "member", mode: "team" },
		});
		const started = await post("/runs", bearerHeaders(key.key), {
			sessionIds: [s.sessionId],
			...window(),
		});
		expect(started.status).toBe(202);
		const { id } = (await started.json()) as { id: string };
		await worker.stopAnalysisWorker(50);
		const row = await store.getRunRow(id);
		if (!row) throw new Error("run missing");
		expect(row.requestedByUserId).toBe(t.a.id);
		expect(row.requestedByKeyId).toBe(key.id);
		const { withTransaction } = await import("../db/with-transaction.js");
		const { rejudgeRunAuthority } = await import("../services/ai/analysis/authority.js");
		expect(await withTransaction((tx) => rejudgeRunAuthority(row, [s.sessionId], tx))).toBe(true);
		const revoked = await app.request(`/api/v1/api-keys/${key.id}`, {
			method: "DELETE",
			headers: await browser(t.a.id),
		});
		expect(revoked.status).toBeLessThan(300);
		expect(await withTransaction((tx) => rejudgeRunAuthority(row, [s.sessionId], tx))).toBe(false);
	});

	test("daily run limit", async () => {
		const user = await seedLocalUser("an-daily");
		const id = await seedConsentedSession();
		await getDb()
			.insert(schema.aiAnalysisQuota)
			.values({
				subject: `user:${user.id}`,
				capDate: store.capDateOf(new Date()),
				used: store.ANALYSIS_DAILY_RUN_LIMIT,
			});
		const res = await post("/runs", await browser(user.id), { sessionIds: [id], ...window() });
		expect(res.status).toBe(429);
		expect(await errorOf(res)).toBe("daily_run_limit");
		expect((await getDb().select().from(schema.aiAnalysisRuns)).length).toBe(0);
	});

	test("preview limiter is separate from create", async () => {
		const user = await seedLocalUser("an-limit");
		const id = await seedConsentedSession();
		const headers = await browser(user.id);
		const statuses: number[] = [];
		for (let i = 0; i < 4; i++) {
			statuses.push((await post("/runs", headers, { sessionIds: [id], ...window() })).status);
		}
		expect(statuses[3]).toBe(429);
		expect(statuses.slice(0, 3)).not.toContain(429);
		const limited = await post("/runs", headers, { sessionIds: [id], ...window() });
		expect(await errorOf(limited)).toBe("rate_limited");
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
		const preview = await post("/preview", headers, { sessionIds: [id], ...window() });
		expect(preview.status).toBe(200);
	});

	test("API key gets human_required on the report body", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const key = await seedKey("an-manage", ["manage"], t.a.id);
		const res = await get(`/runs/${run.id}`, bearerHeaders(key.key));
		expect(res.status).toBe(403);
		expect(await errorOf(res)).toBe("human_required");
		// Not even an absent run is distinguishable from a present one.
		expect(await errorOf(await get("/runs/no-such-run", bearerHeaders(key.key)))).toBe(
			"human_required",
		);
	});

	test("API key reads the meta projection", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const key = await seedKey("an-meta", ["manage"], t.a.id);
		const res = await get(`/runs/${run.id}?view=meta`, bearerHeaders(key.key));
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.kind).toBe("meta");
		expect((body.sessions as Array<{ sessionId: string }>)[0]?.sessionId).toBe(run.sessionId);
		for (const banned of ["report", "scope", "coverage", "provenance"]) {
			expect(banned in body).toBe(false);
		}
		const other = await seedKey("an-meta-b", ["manage"], t.b.id);
		expect((await get(`/runs/${run.id}?view=meta`, bearerHeaders(other.key))).status).toBe(404);
	});

	test("demoted admin sees a tombstone for others' sessions", async () => {
		const t = await team();
		const s = await seedConsented({
			ownerUserId: t.a.id,
			actor: { userId: t.a.id, label: "user", role: "member", mode: "team" },
		});
		const { queueRun } = await import("../test-utils/analysis-harness.js");
		const id = await queueRun([s.sessionId], { userId: t.admin.id });
		expect(
			((await (await get(`/runs/${id}`, await browser(t.admin.id))).json()) as { kind: string })
				.kind,
		).toBe("run");
		await getDb().update(schema.users).set({ role: "user" }).where(eq(schema.users.id, t.admin.id));
		const res = await get(`/runs/${id}`, await browser(t.admin.id));
		expect(((await res.json()) as { kind: string }).kind).toBe("tombstone");
	});

	test("foreign origin refused on preview, create and cancel", async () => {
		const t = await team();
		const run = await ownedRun(t.a);
		const headers = await browser(t.a.id);
		headers.set("Origin", "https://evil.example");
		for (const [path, body] of [
			["/preview", { sessionIds: [run.sessionId], ...window() }],
			["/runs", { sessionIds: [run.sessionId], ...window() }],
			[`/runs/${run.id}/cancel`, {}],
		] as const) {
			const res = await post(path, headers, body);
			expect(res.status).toBe(403);
			expect(await errorOf(res)).toBe("bad_origin");
		}
		// The cancel itself works for the owner and ends the queued run.
		const ok = await post(`/runs/${run.id}/cancel`, await browser(t.a.id), {});
		expect(ok.status).toBe(200);
		expect((await store.getRunRow(run.id))?.status).toBe("cancelled");
		expect(await errorOf(await post(`/runs/${run.id}/cancel`, await browser(t.a.id), {}))).toBe(
			"not_queued",
		);
		const other = await post(`/runs/${run.id}/cancel`, await browser(t.b.id), {});
		expect(await errorOf(other)).toBe("run_not_found");
	});
});
