/**
 * Work log routes (AGEN-166) over the real app: the caller's own log, the human-only rule, the origin gate and the
 * admin's audited read. Real SQLite by default, Postgres under AGENTPULSE_TEST_BACKEND=postgres.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { enableAnalysis, resetAnalysisWorld } from "../test-utils/analysis-harness.js";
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
import { cleanWorklogFixture, insertRun } from "../test-utils/worklog-fixture.js";

const { config } = await import("../config.js");
const { initializeDatabase } = await import("../db/client.js");
const { app } = await import("../app.js");
const limits = await import("../services/analysis-request-limit.js");
const worker = await import("../services/ai/analysis/worker.js");
const wl = await import("../services/ai/analysis/worklog.js");

const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());

async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	await worker.stopAnalysisWorker(50);
	await cleanWorklogFixture();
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
afterAll(reset);

const browser = async (userId: string) => {
	const headers = await cookieHeadersFor(userId);
	headers.set("Sec-Fetch-Site", "same-origin");
	return headers;
};
const jsonHeaders = (headers: Headers) => {
	const merged = new Headers(headers);
	merged.set("Content-Type", "application/json");
	return merged;
};
const url = (path: string) => `/api/v1/ai/worklog${path}`;
const get = (path: string, headers: Headers) => app.request(url(path), { headers });
const send = (method: string, path: string, headers: Headers, body?: unknown) =>
	app.request(url(path), {
		method,
		headers: jsonHeaders(headers),
		body: body === undefined ? undefined : JSON.stringify(body),
	});
const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

async function team() {
	await setStoredMode("team");
	const a = await seedLocalUser("wr-a");
	const b = await seedLocalUser("wr-b");
	const admin = await seedLocalUser("wr-admin", "admin");
	return { a, b, admin };
}

describe("work log routes", () => {
	test("manual generation only for the caller's local yesterday", async () => {
		const t = await team();
		const headers = await browser(t.a.id);
		// Off until the person turns it on.
		expect(await errorOf(await send("POST", `/days/${yesterday()}/generate`, headers))).toBe(
			"worklog_disabled",
		);
		// Turned on a week ago, so yesterday is inside what the log covers.
		await wl.saveWorklogSettings(
			{
				subject: wl.worklogSubject(t.a.id),
				userId: t.a.id,
				enabled: true,
				timezone: "UTC",
			},
			new Date(Date.now() - 7 * 86_400_000),
		);
		// The day before yesterday is the scheduler's catch-up, never a person's request; today isn't over.
		for (const date of [daysAgo(2), new Date().toISOString().slice(0, 10)]) {
			const res = await send("POST", `/days/${date}/generate`, headers);
			expect(res.status).toBe(409);
			expect(await errorOf(res)).toBe("worklog_date_not_allowed");
		}
		expect((await send("POST", "/days/not-a-date/generate", headers)).status).toBe(400);
		// Refusals spend the create limiter like any attempt (3 a minute); start the last step fresh.
		limits._resetAnalysisLimitsForTest();
		// Yesterday with nothing consented is a finished "no sessions" day, not a run.
		const ok = await send("POST", `/days/${yesterday()}/generate`, headers);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ noSessions: true });
		const view = (await (await get(`/days/${yesterday()}`, headers)).json()) as { state: string };
		expect(view.state).toBe("no_sessions");
	});

	test("API key is human_required on the day read", async () => {
		const t = await team();
		const key = await seedKey("wr-manage", ["manage"], t.a.id);
		const headers = bearerHeaders(key.key);
		for (const [method, path] of [
			["GET", "/settings"],
			["GET", "/days"],
			["GET", `/days/${yesterday()}`],
		] as const) {
			const res = await app.request(url(path), { method, headers });
			expect(res.status).toBe(403);
			expect(await errorOf(res)).toBe("human_required");
		}
		const put = await app.request(url("/settings"), {
			method: "PUT",
			headers: jsonHeaders(headers),
			body: JSON.stringify({ enabled: true, timezone: "UTC" }),
		});
		expect(await errorOf(put)).toBe("human_required");
		const observe = await seedKey("wr-observe", ["observe"], t.a.id);
		expect(
			(await app.request(url("/settings"), { headers: bearerHeaders(observe.key) })).status,
		).toBe(403);
	});

	test("foreign origin refused", async () => {
		const t = await team();
		const headers = await browser(t.a.id);
		headers.set("Origin", "https://evil.example");
		for (const [method, path, body] of [
			["PUT", "/settings", { enabled: true, timezone: "UTC" }],
			["POST", `/days/${yesterday()}/generate`, undefined],
		] as const) {
			const res = await send(method, path, headers, body);
			expect(res.status).toBe(403);
			expect(await errorOf(res)).toBe("bad_origin");
		}
		expect((await wl.getWorklogSettings(wl.worklogSubject(t.a.id))).enabled).toBe(false);
	});

	test("a date that doesn't exist is 400 invalid_date on every route that takes one", async () => {
		const t = await team();
		const headers = await browser(t.a.id);
		const refused: string[] = [];
		const expected: string[] = [];
		const check = async (label: string, res: Response) => {
			expected.push(`${label} 400 invalid_date`);
			const error = res.status === 500 ? "" : await errorOf(res);
			refused.push(`${label} ${res.status} ${error}`);
		};
		for (const bad of ["2026-99-99", "2026-02-30", "2026-00-10", "garbage"]) {
			const day = `/days/${bad}`;
			await check(`to=${bad}`, await get(`/days?to=${bad}`, headers));
			await check(`from=${bad}`, await get(`/days?from=${bad}`, headers));
			await check(`from,to=${bad}`, await get(`/days?from=${bad}&to=${bad}`, headers));
			await check(`day ${bad}`, await get(day, headers));
			await check(`version ${bad}`, await get(`${day}/versions/run-1`, headers));
			await check(`generate ${bad}`, await send("POST", `${day}/generate`, headers));
			await check(
				`save ${bad}`,
				await send("POST", `${day}/edits`, headers, {
					runId: "run-1",
					baseToken: null,
					text: "x",
				}),
			);
			await check(
				`choose ${bad}`,
				await send("PUT", `${day}/standing`, headers, {
					runId: "run-1",
					editId: null,
					baseToken: null,
				}),
			);
			await check(
				`delete ${bad}`,
				await send("DELETE", `${day}/edits/edit-1?baseToken=none`, headers),
			);
		}
		expect(refused).toEqual(expected);
	});

	test("settings are strict about their body and the zone", async () => {
		const t = await team();
		const headers = await browser(t.a.id);
		expect(await errorOf(await send("PUT", "/settings", headers, { enabled: true }))).toBe(
			"invalid_body",
		);
		expect(
			await errorOf(
				await send("PUT", "/settings", headers, { enabled: true, timezone: "Mars/Base" }),
			),
		).toBe("invalid_timezone");
		expect(((await (await get("/settings", headers)).json()) as { enabled: boolean }).enabled).toBe(
			false,
		);
		const saved = await send("PUT", "/settings", headers, { enabled: true, timezone: "UTC" });
		expect(saved.status).toBe(200);
		expect(((await saved.json()) as { enabled: boolean }).enabled).toBe(true);
	});

	test("member cannot read another member's day", async () => {
		const t = await team();
		const subject = wl.worklogSubject(t.a.id);
		await insertRun({ subject, userId: t.a.id, date: daysAgo(3), noSessions: true });
		const own = await get(`/days/${daysAgo(3)}`, await browser(t.a.id));
		expect(((await own.json()) as { state: string }).state).toBe("no_sessions");
		// Another member sees only their own (empty) day, and cannot name the owner's subject.
		const mine = await get(`/days/${daysAgo(3)}`, await browser(t.b.id));
		expect(((await mine.json()) as { state: string }).state).toBe("none");
		const foreign = await get(
			`/days/${daysAgo(3)}?subject=${encodeURIComponent(subject)}`,
			await browser(t.b.id),
		);
		expect(foreign.status).toBe(403);
		expect(await errorOf(foreign)).toBe("not_owner");
		const list = (await (await get("/days", await browser(t.b.id))).json()) as { days: unknown[] };
		expect(list.days).toEqual([]);
	});

	test("settings and the day list are the caller's own", async () => {
		const t = await team();
		const subject = wl.worklogSubject(t.a.id);
		const owner = await browser(t.a.id);
		await send("PUT", "/settings", owner, { enabled: true, timezone: "UTC" });
		await insertRun({ subject, userId: t.a.id, date: daysAgo(3), noSessions: true });
		const other = await browser(t.b.id);
		const settings = (await (await get("/settings", other)).json()) as { enabled: boolean };
		expect(settings.enabled).toBe(false);
		const foreign = await get(`/days?subject=${encodeURIComponent(subject)}`, other);
		expect(foreign.status).toBe(403);
		expect(await errorOf(foreign)).toBe("not_owner");
		const list = (await (await get("/days", owner)).json()) as { days: unknown[] };
		expect(list.days).toHaveLength(1);
	});

	test("admin read is audited", async () => {
		const t = await team();
		const subject = wl.worklogSubject(t.a.id);
		await insertRun({ subject, userId: t.a.id, date: daysAgo(3), noSessions: true });
		const logs = captureLogs();
		try {
			const res = await get(
				`/days/${daysAgo(3)}?subject=${encodeURIComponent(subject)}`,
				await browser(t.admin.id),
			);
			expect(res.status).toBe(200);
			expect(((await res.json()) as { state: string }).state).toBe("no_sessions");
			await Bun.sleep(20);
			const audit = logs.lines.filter((l) => l.includes('"analysis_admin_read"'));
			expect(audit).toHaveLength(1);
			expect(audit[0]).toContain(subject);
			// An admin reading their own day writes no such line.
			await get(`/days/${daysAgo(3)}`, await browser(t.admin.id));
			await Bun.sleep(20);
			expect(logs.lines.filter((l) => l.includes('"analysis_admin_read"'))).toHaveLength(1);
		} finally {
			logs.restore();
		}
	});

	test("the reports list holds no work-log runs, and kind=worklog lists them", async () => {
		const t = await team();
		await insertRun({ subject: wl.worklogSubject(t.a.id), userId: t.a.id, date: daysAgo(3) });
		const headers = await browser(t.a.id);
		const reports = (await (await app.request("/api/v1/ai/analysis/runs", { headers })).json()) as {
			runs: unknown[];
		};
		expect(reports.runs).toEqual([]);
		const logs = (await (
			await app.request("/api/v1/ai/analysis/runs?kind=worklog", { headers })
		).json()) as { runs: Array<{ runKind: string }> };
		expect(logs.runs.map((r) => r.runKind)).toEqual(["worklog"]);
		expect((await app.request("/api/v1/ai/analysis/runs?kind=nope", { headers })).status).toBe(400);
	});
});
