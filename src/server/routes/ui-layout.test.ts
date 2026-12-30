/** POST /ui-layout (AGEN-188): scopes, body, limits, identity, opt-out and what leaves the server. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { uiLayoutCounters, uiLayoutReports, settings } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { seedKey, seedLocalUser, cookieHeadersFor, jsonRequest } = await import(
	"../test-utils/team-fixtures.js"
);
const { resetUiLayoutLimitsForTests, setUiLayoutLimiterClockForTests } = await import(
	"./ui-layout.js"
);
const telemetry = await import("../services/telemetry.js");
const svc = await import("../services/ui-layout-reports.js");
const { runRetentionPass } = await import("../services/retention-service.js");
const { upsertSetting } = await import("../services/settings-service.js");

const originalDisableAuth = config.disableAuth;
const PATH = "/api/v1/ui-layout";
const BODY = { layout: "classic", reason: "switch" };
const savedEnv = { dnt: process.env.DO_NOT_TRACK, tel: process.env.AGENTPULSE_TELEMETRY };

async function rows() {
	return getDb().select().from(uiLayoutReports);
}
async function wipe() {
	await getDb().delete(uiLayoutReports);
	await getDb().delete(uiLayoutCounters);
}
function restoreEnv() {
	for (const [k, v] of [
		["DO_NOT_TRACK", savedEnv.dnt],
		["AGENTPULSE_TELEMETRY", savedEnv.tel],
	] as const) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
}
function post(headers: Headers | Record<string, string>, body: unknown = BODY) {
	return app.request(PATH, jsonRequest("POST", body, new Headers(headers)));
}
const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

beforeAll(async () => {
	await initializeDatabase();
	(config as Record<string, unknown>).disableAuth = false;
});
beforeEach(async () => {
	await wipe();
	resetUiLayoutLimitsForTests();
});
afterEach(async () => {
	restoreEnv();
	setUiLayoutLimiterClockForTests(null);
	await wipe();
	await getDb().delete(settings).where(eq(settings.key, "telemetry:last_payload"));
});
afterAll(() => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
});

describe("scopes and identity", () => {
	test("a manage key and a signed-in person may report; the identity is the key id or user id", async () => {
		const manage = await seedKey("ul-manage", ["manage"]);
		expect((await post(bearer(manage.key))).status).toBe(204);
		const person = await seedLocalUser("ul-person");
		expect((await post(await cookieHeadersFor(person.id))).status).toBe(204);
		const identities = (await rows()).map((r) => r.identity).sort();
		expect(identities).toEqual([manage.id, person.id].sort());
	});

	test("observe, ingest and respond keys get 403 and nothing is stored", async () => {
		for (const scope of ["observe", "ingest", "respond"]) {
			const key = await seedKey(`ul-${scope}`, [scope]);
			expect({ scope, status: (await post(bearer(key.key))).status }).toEqual({
				scope,
				status: 403,
			});
		}
		expect(await rows()).toHaveLength(0);
	});

	test("no credential is 401 and auth off reports as one identity, local", async () => {
		expect((await post({})).status).toBe(401);
		(config as Record<string, unknown>).disableAuth = true;
		try {
			expect((await post({})).status).toBe(204);
			expect((await rows()).map((r) => r.identity)).toEqual(["local"]);
		} finally {
			(config as Record<string, unknown>).disableAuth = false;
		}
	});
});

describe("body and origin", () => {
	test("exactly the two known keys with known values", async () => {
		const key = await seedKey("ul-body", ["manage"]);
		for (const body of [
			{ layout: "classic" },
			{ layout: "classic", reason: "switch", extra: 1 },
			{ layout: "sideways", reason: "switch" },
			{ layout: "classic", reason: "because" },
			[],
			null,
			"x",
		]) {
			expect({ body, status: (await post(bearer(key.key), body)).status }).toEqual({
				body,
				status: 400,
			});
		}
		expect(
			(
				await app.request(PATH, {
					method: "POST",
					headers: { ...bearer(key.key), "Content-Type": "application/json" },
					body: "{",
				})
			).status,
		).toBe(400);
		expect(await rows()).toHaveLength(0);
	});

	test("over 1 KiB is 413, a foreign Origin 403, a non-JSON type 415", async () => {
		const key = await seedKey("ul-guard", ["manage"]);
		expect(
			(await post(bearer(key.key), { layout: "classic", reason: "switch", pad: "x".repeat(2000) }))
				.status,
		).toBe(413);
		expect((await post({ ...bearer(key.key), Origin: "https://evil.example" })).status).toBe(403);
		const res = await app.request(PATH, {
			method: "POST",
			headers: { ...bearer(key.key), "Content-Type": "text/plain" },
			body: JSON.stringify(BODY),
		});
		expect(res.status).toBe(415);
	});
});

describe("limits", () => {
	test("11th request in a minute from one caller is 429 with Retry-After, and the window then reopens", async () => {
		let now = 1_000_000;
		setUiLayoutLimiterClockForTests(() => now);
		const key = await seedKey("ul-limit", ["manage"]);
		for (let i = 0; i < 10; i++) expect((await post(bearer(key.key))).status).toBe(204);
		const res = await post(bearer(key.key));
		expect(res.status).toBe(429);
		expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
		now += 61_000;
		expect((await post(bearer(key.key))).status).toBe(204);
	});

	test("600 a minute process-wide, across callers", async () => {
		setUiLayoutLimiterClockForTests(() => 5_000_000);
		const keys = [];
		for (let i = 0; i < 61; i++) keys.push(await seedKey(`ul-g${i}`, ["manage"]));
		let ok = 0;
		let limited = 0;
		for (const key of keys) {
			for (let i = 0; i < 10; i++) {
				const status = (await post(bearer(key.key))).status;
				if (status === 204) ok++;
				else if (status === 429) limited++;
			}
		}
		expect(ok).toBe(600);
		expect(limited).toBe(10);
	});
});

describe("opt-out", () => {
	test("DO_NOT_TRACK answers 204 and stores nothing", async () => {
		process.env.DO_NOT_TRACK = "1";
		const key = await seedKey("ul-dnt", ["manage"]);
		expect((await post(bearer(key.key))).status).toBe(204);
		expect(await rows()).toHaveLength(0);
	});

	test("AGENTPULSE_TELEMETRY=off does the same", async () => {
		process.env.AGENTPULSE_TELEMETRY = "off";
		const key = await seedKey("ul-off", ["manage"]);
		expect((await post(bearer(key.key))).status).toBe(204);
		expect(await rows()).toHaveLength(0);
	});

	test("opting out after a ping that carried ui_layouts: cleanup empties the tables, strips the saved payload, and GET /settings and diagnostics never return the field", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "switch" });
		await upsertSetting(
			"telemetry:last_payload",
			{
				event_kind: "heartbeat",
				ui_layouts: { current: 0, classic: 1, switched_to_classic: 1, window_days: 30 },
			},
			{ allowProtected: true },
		);
		process.env.DO_NOT_TRACK = "1";
		const admin = await seedKey("ul-admin", ["manage"]);

		// Read-side drop, before any cleanup ran.
		const diag = await telemetry.getTelemetryDiagnostics();
		expect(JSON.stringify(diag.lastPayload)).not.toContain("ui_layouts");
		expect(diag.uiLayouts).toBeNull();
		const settingsRes = await app.request("/api/v1/settings", { headers: bearer(admin.key) });
		expect(JSON.stringify(await settingsRes.json())).not.toContain("ui_layouts");

		await telemetry.enforceUiLayoutOptOut();
		expect(await rows()).toHaveLength(0);
		const [saved] = await getDb()
			.select()
			.from(settings)
			.where(eq(settings.key, "telemetry:last_payload"));
		expect(JSON.stringify(saved?.value)).not.toContain("ui_layouts");
		expect(JSON.stringify(saved?.value)).toContain("heartbeat");

		// A retention pass does the same while opted out.
		await svc.recordUiLayout({ identity: "b", layout: "current", reason: "load" });
		await runRetentionPass();
		expect(await rows()).toHaveLength(0);
	});

	test("a saved payload without the field is left untouched", async () => {
		await upsertSetting(
			"telemetry:last_payload",
			{ event_kind: "heartbeat" },
			{ allowProtected: true },
		);
		process.env.DO_NOT_TRACK = "1";
		await telemetry.enforceUiLayoutOptOut();
		const [saved] = await getDb()
			.select()
			.from(settings)
			.where(eq(settings.key, "telemetry:last_payload"));
		expect(saved?.value).toEqual({ event_kind: "heartbeat" });
	});
});

describe("what leaves the server", () => {
	test("the ping carries counts only (never an identity) once the server flag is on, and nothing while it is off or opted out", async () => {
		const key = await seedKey("ul-exposure", ["manage"]);
		await post(bearer(key.key));
		const off = await telemetry.collectPing();
		expect(off.ui_layouts).toBeUndefined();

		process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS = "on";
		try {
			const on = await telemetry.collectPing();
			expect(on.ui_layouts).toEqual({
				current: 0,
				classic: 1,
				switched_to_classic: 1,
				window_days: 30,
			});
			expect(JSON.stringify(on)).not.toContain(key.id);
			const diag = await telemetry.getTelemetryDiagnostics();
			expect(JSON.stringify(diag)).not.toContain(key.id);
			const admin = await seedKey("ul-exp-admin", ["manage"]);
			const status = await app.request("/api/v1/telemetry/status", { headers: bearer(admin.key) });
			expect(JSON.stringify(await status.json())).not.toContain(key.id);
			const all = await app.request("/api/v1/settings", { headers: bearer(admin.key) });
			expect(JSON.stringify(await all.json())).not.toContain(key.id);
		} finally {
			Reflect.deleteProperty(process.env, "AGENTPULSE_TELEMETRY_UI_LAYOUTS");
		}
	});
});
