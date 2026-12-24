/**
 * Analysis consent routes (AGEN-165, D3) over the real app: who may grant and withdraw, the gate order, the
 * human-only grant, and that an owner change voids consent. Real SQLite by default, Postgres under
 * AGENTPULSE_TEST_BACKEND=postgres.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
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
const { sessions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const labs = await import("../services/labs-service.js");
const { changeSessionOwner } = await import("../services/session-owner-admin.js");

const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());

const made: string[] = [];
async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	for (const id of made.splice(0)) await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	await resetIdentityState();
	await clearInstanceSettings();
	await labs.setLabsFlag("analysisReports", true);
}
beforeEach(reset);
afterEach(reset);
afterAll(async () => {
	await labs.setLabsFlag("analysisReports", false);
	await reset();
});

let counter = 0;
async function seedSession(ownerUserId: string | null) {
	counter++;
	const sessionId = `analysis-consent-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType: "claude_code", ownerUserId });
	return sessionId;
}

const URL = (id: string) => `/api/v1/sessions/${id}/analysis-consent`;
const browser = async (userId: string, extra: Record<string, string> = {}) => {
	const headers = await cookieHeadersFor(userId);
	headers.set("Sec-Fetch-Site", "same-origin");
	for (const [k, v] of Object.entries(extra)) headers.set(k, v);
	return headers;
};
const put = (id: string, headers: Headers, body: unknown) => {
	const merged = new Headers(headers);
	merged.set("Content-Type", "application/json");
	return app.request(URL(id), { method: "PUT", headers: merged, body: JSON.stringify(body) });
};
const get = (id: string, headers: Headers) => app.request(URL(id), { headers });
const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
const stateOf = async (res: Response) =>
	(await res.json()) as { consented: boolean; valid: boolean; grantedAt: string | null };

async function team() {
	await setStoredMode("team");
	const owner = await seedLocalUser("ac-owner");
	const member = await seedLocalUser("ac-member");
	const admin = await seedLocalUser("ac-admin", "admin");
	return { owner, member, admin };
}

describe("analysis-consent routes", () => {
	test("the consent read counts the finished reports a withdrawal would delete", async () => {
		const user = await seedLocalUser("ac-count");
		const id = await seedSession(null);
		const headers = await browser(user.id);
		await put(id, headers, { consented: true });
		const read = async () =>
			((await (await get(id, await browser(user.id))).json()) as { affectedReports: number })
				.affectedReports;
		expect(await read()).toBe(0);
		const H = await import("../test-utils/analysis-harness.js");
		const queued = await H.queueRun([id]);
		expect(await read()).toBe(0); // a queued run is not a finished report
		const { aiAnalysisRuns } = await import("../db/schema/index.js");
		await getDb()
			.update(aiAnalysisRuns)
			.set({ status: "succeeded" })
			.where(eq(aiAnalysisRuns.id, queued));
		expect(await read()).toBe(1);
		const gone = await put(id, await browser(user.id), { consented: false });
		expect(((await gone.json()) as { affectedReports: number }).affectedReports).toBe(0);
	});

	test("duplicate grant keeps granted_at", async () => {
		const user = await seedLocalUser("ac-solo");
		const id = await seedSession(null);
		const headers = await browser(user.id);
		const first = await stateOf(await put(id, headers, { consented: true }));
		expect(first.valid).toBe(true);
		await Bun.sleep(5);
		const second = await put(id, await browser(user.id), { consented: true });
		expect(second.status).toBe(200);
		expect((await stateOf(second)).grantedAt).toBe(first.grantedAt);
	});

	test("consent writes are throttled per caller before the admin lock", async () => {
		const { _resetAnalysisLimitsForTest, ANALYSIS_CONSENT_LIMIT_PER_MINUTE } = await import(
			"../services/analysis-request-limit.js"
		);
		_resetAnalysisLimitsForTest();
		const user = await seedLocalUser("ac-throttle");
		const id = await seedSession(null);
		for (let i = 0; i < ANALYSIS_CONSENT_LIMIT_PER_MINUTE; i++) {
			expect((await put(id, await browser(user.id), { consented: false })).status).toBe(200);
		}
		const refused = await put(id, await browser(user.id), { consented: false });
		expect(refused.status).toBe(429);
		expect(await errorOf(refused)).toBe("rate_limited");
		expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
		_resetAnalysisLimitsForTest();
	});

	test("grant by an API key is human_required", async () => {
		const user = await seedLocalUser("ac-key-owner");
		const key = await seedKey("ac-key", ["manage"], user.id);
		const id = await seedSession(null);
		const res = await put(id, bearerHeaders(key.key), { consented: true });
		expect(res.status).toBe(403);
		expect(await errorOf(res)).toBe("human_required");
		// A key may still withdraw.
		expect((await put(id, bearerHeaders(key.key), { consented: false })).status).toBe(200);
	});

	test("team mode: only the owner grants an owned session", async () => {
		const t = await team();
		const id = await seedSession(t.owner.id);
		const admin = await put(id, await browser(t.admin.id), { consented: true });
		expect(admin.status).toBe(403);
		expect(await errorOf(admin)).toBe("not_owner");
		// Another member can't even read it: the same 404 a missing session gets.
		const other = await put(id, await browser(t.member.id), { consented: true });
		expect(other.status).toBe(404);
		expect(await errorOf(other)).toBe("session_not_found");
		expect((await put(id, await browser(t.owner.id), { consented: true })).status).toBe(200);
	});

	test("team mode: only an admin grants an unowned session", async () => {
		const t = await team();
		const id = await seedSession(null);
		const member = await put(id, await browser(t.member.id), { consented: true });
		expect(member.status).toBe(403);
		expect(await errorOf(member)).toBe("not_owner");
		expect((await put(id, await browser(t.admin.id), { consented: true })).status).toBe(200);
	});

	test("consent read for an unreadable session is 404", async () => {
		const t = await team();
		const id = await seedSession(t.owner.id);
		expect((await get(id, await browser(t.member.id))).status).toBe(404);
		expect((await get("no-such-session", await browser(t.owner.id))).status).toBe(404);
		expect((await get(id, await browser(t.owner.id))).status).toBe(200);
	});

	test("owner change voids consent", async () => {
		const t = await team();
		const id = await seedSession(t.owner.id);
		expect(
			(await stateOf(await put(id, await browser(t.owner.id), { consented: true }))).valid,
		).toBe(true);
		await changeSessionOwner(id, t.member.id);
		const after = await stateOf(await get(id, await browser(t.admin.id)));
		expect(after).toMatchObject({ consented: false, valid: false });
	});

	test("withdrawal needs no AI or Labs gate", async () => {
		const user = await seedLocalUser("ac-withdraw");
		const id = await seedSession(null);
		expect((await put(id, await browser(user.id), { consented: true })).status).toBe(200);
		await labs.setLabsFlag("analysisReports", false);
		expect((await put(id, await browser(user.id), { consented: true })).status).toBe(409);
		const res = await put(id, await browser(user.id), { consented: false });
		expect(res.status).toBe(200);
		expect((await stateOf(res)).consented).toBe(false);
	});

	test("foreign origin refused for a grant", async () => {
		const user = await seedLocalUser("ac-origin");
		const id = await seedSession(null);
		const res = await put(id, await browser(user.id, { Origin: "https://evil.example" }), {
			consented: true,
		});
		expect(res.status).toBe(403);
		expect(await errorOf(res)).toBe("bad_origin");
		const withdrawal = await put(id, await browser(user.id, { Origin: "https://evil.example" }), {
			consented: false,
		});
		expect(withdrawal.status).toBe(403);
	});

	test("grant after an owner change in flight is refused owner_changed", async () => {
		const t = await team();
		const id = await seedSession(t.owner.id);
		const spy = spyOn(labs, "isLabsFlagEnabled").mockImplementation(async () => {
			// The owner changes after the route judged authority and before the grant takes its lock.
			await changeSessionOwner(id, t.member.id);
			return true;
		});
		try {
			const res = await put(id, await browser(t.owner.id), { consented: true });
			expect(res.status).toBe(409);
			expect(await errorOf(res)).toBe("owner_changed");
		} finally {
			spy.mockRestore();
		}
		const after = await stateOf(await get(id, await browser(t.admin.id)));
		expect(after.consented).toBe(false);
	});
});

describe("analysis-consent body", () => {
	test("a bad body is invalid_body, a wrong type 415, an oversized body 413", async () => {
		const user = await seedLocalUser("ac-body");
		const id = await seedSession(null);
		const headers = await browser(user.id);
		expect(await errorOf(await put(id, headers, { consented: "yes" }))).toBe("invalid_body");
		expect(await errorOf(await put(id, headers, { consented: true, extra: 1 }))).toBe(
			"invalid_body",
		);
		const plain = new Headers(headers);
		plain.set("Content-Type", "text/plain");
		const res = await app.request(URL(id), { method: "PUT", headers: plain, body: "x" });
		expect(res.status).toBe(415);
		const big = await put(id, headers, { consented: true, pad: "x".repeat(2000) });
		expect(big.status).toBe(413);
	});
});
