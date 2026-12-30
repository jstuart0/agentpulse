/** POST /ui-layout (AGEN-188): scopes, body, limits, identity, opt-out and what leaves the server. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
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
const { OBSERVE_READ_PATHS, SCOPE_GRANTS } = await import("../auth/route-scope-policy.js");

const originalDisableAuth = config.disableAuth;
const PATH = "/api/v1/ui-layout";
const BODY = { layout: "classic", reason: "switch" };
const savedEnv = {
	dnt: process.env.DO_NOT_TRACK,
	tel: process.env.AGENTPULSE_TELEMETRY,
	field: process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS,
};
const savedFetch = globalThis.fetch;
const SEEDED_PAYLOAD = {
	installation_id: "inst-1",
	version: "9.9.9",
	event_kind: "heartbeat",
	agent_types: { claude_code: 2 },
	ui_layouts: {
		current: 0,
		classic: 1,
		switched_to_classic: 1,
		list_status: 0,
		list_tree: 0,
		window_days: 30,
	},
};
const SEEDED_WITHOUT_LAYOUTS = (() => {
	const { ui_layouts: _dropped, ...rest } = SEEDED_PAYLOAD;
	return rest;
})();

async function ddl(statement: ReturnType<typeof sql>): Promise<void> {
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable raw statement (SQLite run, Postgres execute)
	const db = getDb() as any;
	await (config.dialect === "postgres" ? db.execute(statement) : db.run(statement));
}
async function savedPayload(): Promise<unknown> {
	const [saved] = await getDb()
		.select()
		.from(settings)
		.where(eq(settings.key, "telemetry:last_payload"));
	return saved?.value;
}
async function seedPayload() {
	await upsertSetting("telemetry:last_payload", SEEDED_PAYLOAD, { allowProtected: true });
}
/** Polls (no timer) until a fire-and-forget cleanup has emptied the table. */
async function untilNoRows() {
	for (let i = 0; i < 2000 && (await rows()).length > 0; i++)
		await new Promise((r) => setImmediate(r));
}
/** Stubs fetch and records every request body sent to the telemetry endpoint. */
function stubFetch(): string[] {
	const bodies: string[] = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
		bodies.push(String(init?.body ?? ""));
		return new Response("{}", { status: 200 });
	}) as unknown as typeof fetch;
	return bodies;
}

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
		["AGENTPULSE_TELEMETRY_UI_LAYOUTS", savedEnv.field],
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
	globalThis.fetch = savedFetch;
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
			{ layout: "current", reason: "load", sessionList: "grid" },
			{ layout: "current", reason: "load", sessionList: 1 },
			{ layout: "classic", reason: "switch", sessionList: "status" },
			{ layout: "current", reason: "load", sessionList: "tree", extra: 1 },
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

	test("a Current report may carry sessionList (status, tree or null) and it is stored; one without leaves it null", async () => {
		const person = await seedLocalUser("ul-list");
		const headers = await cookieHeadersFor(person.id);
		const stored = async () => (await rows()).find((r) => r.identity === person.id)?.sessionList;
		expect(
			(await post(headers, { layout: "current", reason: "load", sessionList: "tree" })).status,
		).toBe(204);
		expect(await stored()).toBe("tree");
		expect(
			(await post(headers, { layout: "current", reason: "switch", sessionList: "status" })).status,
		).toBe(204);
		expect(await stored()).toBe("status");
		expect((await post(headers, { layout: "current", reason: "load" })).status).toBe(204);
		expect(await stored()).toBeNull();
		expect(
			(await post(headers, { layout: "current", reason: "load", sessionList: null })).status,
		).toBe(204);
		expect(await stored()).toBeNull();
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
		await seedPayload();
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
		expect(await savedPayload()).toEqual(SEEDED_WITHOUT_LAYOUTS);
	});

	test("a retention pass alone does the cleanup: tables emptied, saved payload equals the seed minus ui_layouts", async () => {
		await svc.recordUiLayout({ identity: "b", layout: "current", reason: "load" });
		await seedPayload();
		process.env.DO_NOT_TRACK = "1";
		await runRetentionPass();
		expect(await rows()).toHaveLength(0);
		expect(await savedPayload()).toEqual(SEEDED_WITHOUT_LAYOUTS);
	});

	test("startTelemetry() under DO_NOT_TRACK runs the boot cleanup", async () => {
		await svc.recordUiLayout({ identity: "boot", layout: "classic", reason: "switch" });
		await seedPayload();
		process.env.DO_NOT_TRACK = "1";
		const log = console.log;
		console.log = () => {};
		try {
			telemetry.startTelemetry();
		} finally {
			console.log = log;
		}
		await untilNoRows();
		expect(await rows()).toHaveLength(0);
		for (let i = 0; i < 2000; i++) {
			if (JSON.stringify(await savedPayload()) === JSON.stringify(SEEDED_WITHOUT_LAYOUTS)) break;
			await new Promise((r) => setImmediate(r));
		}
		expect(await savedPayload()).toEqual(SEEDED_WITHOUT_LAYOUTS);
	});

	test("AGENTPULSE_TELEMETRY_UI_LAYOUTS=off: the route stores nothing, and cleanup and the read side treat it as not collected", async () => {
		const key = await seedKey("ul-field-off", ["manage"]);
		await svc.recordUiLayout({ identity: "pre", layout: "classic", reason: "switch" });
		await seedPayload();
		process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS = "off";

		expect((await post(bearer(key.key))).status).toBe(204);
		expect((await rows()).map((r) => r.identity)).toEqual(["pre"]);

		const diag = await telemetry.getTelemetryDiagnostics();
		expect(diag.uiLayouts).toBeNull();
		expect(diag.lastPayload).toEqual(SEEDED_WITHOUT_LAYOUTS as never);
		const all = await app.request("/api/v1/settings", { headers: bearer(key.key) });
		expect(JSON.stringify(await all.json())).not.toContain("ui_layouts");

		// Boot: the cleanup runs even though telemetry itself stays on (timers stubbed out).
		const realTimeout = globalThis.setTimeout;
		const realInterval = globalThis.setInterval;
		const log = console.log;
		console.log = () => {};
		globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
		globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
		try {
			telemetry.startTelemetry();
		} finally {
			globalThis.setTimeout = realTimeout;
			globalThis.setInterval = realInterval;
			console.log = log;
		}
		await untilNoRows();
		expect(await rows()).toHaveLength(0);
	});

	test("a store failure is still 204 and the log line carries no identity", async () => {
		const key = await seedKey("ul-fail", ["manage"]);
		const errors: unknown[][] = [];
		const realError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		// Make the write fail for real: a switch to classic bumps the counter in the same transaction, and that table is away.
		await ddl(sql`ALTER TABLE ui_layout_counters RENAME TO ui_layout_counters_away`);
		let status = 0;
		try {
			status = (await post(bearer(key.key))).status;
		} finally {
			await ddl(sql`ALTER TABLE ui_layout_counters_away RENAME TO ui_layout_counters`);
			console.error = realError;
		}
		expect(status).toBe(204);
		expect(errors.length).toBeGreaterThan(0);
		expect(JSON.stringify(errors)).not.toContain(key.id);
		expect(JSON.stringify(errors)).toContain("[ui-layout]");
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
	test("the ping carries counts only (never an identity); the field flag, and opting out, each remove it", async () => {
		const key = await seedKey("ul-exposure", ["manage"]);
		await post(bearer(key.key));

		const on = await telemetry.collectPing();
		expect(on.ui_layouts).toEqual({
			current: 0,
			classic: 1,
			switched_to_classic: 1,
			list_status: 0,
			list_tree: 0,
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

		process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS = "off";
		try {
			expect((await telemetry.collectPing()).ui_layouts).toBeUndefined();
		} finally {
			Reflect.deleteProperty(process.env, "AGENTPULSE_TELEMETRY_UI_LAYOUTS");
		}
	});
});

describe("the stored identities never leave the server, in any body", () => {
	function occurrences(text: string, needle: string): number {
		return text.split(needle).length - 1;
	}

	test("a user id, a key id and the auth-off identity (local) are in none of settings, status, the ping or the sent body", async () => {
		const admin = await seedKey("ul-x-admin", ["manage"]);
		const reader = await seedKey("ul-x-key", ["manage"]);
		const person = await seedLocalUser("ul-x-person");
		const identities = [person.id, reader.id, "local"];

		const bodies = stubFetch();
		const bodiesNow = async (): Promise<string> => {
			const settingsRes = await app.request("/api/v1/settings", { headers: bearer(admin.key) });
			const statusRes = await app.request("/api/v1/telemetry/status", {
				headers: bearer(admin.key),
			});
			const pingRes = await app.request("/api/v1/telemetry/ping", {
				method: "POST",
				headers: bearer(admin.key),
			});
			expect(pingRes.status).toBe(200);
			return [
				await settingsRes.text(),
				await statusRes.text(),
				await pingRes.text(),
				JSON.stringify(await telemetry.collectPing()),
				bodies.join("\n"),
			].join("\n");
		};

		const before = await bodiesNow();
		bodies.length = 0;

		expect((await post(await cookieHeadersFor(person.id))).status).toBe(204);
		expect((await post(bearer(reader.key))).status).toBe(204);
		(config as Record<string, unknown>).disableAuth = true;
		try {
			expect((await post({})).status).toBe(204);
		} finally {
			(config as Record<string, unknown>).disableAuth = false;
		}
		// Positive control: all three identities are stored, so a leak would have something to leak.
		expect((await rows()).map((r) => r.identity).sort()).toEqual([...identities].sort());

		const after = await bodiesNow();
		// The counts did reach the ping (so the bodies searched really carry the feature).
		expect(bodies.join("")).toContain('"ui_layouts":{"current":0,"classic":3');
		for (const id of identities) {
			expect({ id, count: occurrences(after, id) }).toEqual({
				id,
				count: occurrences(before, id),
			});
		}
	});
});

describe("what is sent, end to end (fetch stubbed)", () => {
	test("enabled: ui_layouts is at the top level of the request body and of the saved last payload", async () => {
		await svc.recordUiLayout({ identity: "rt", layout: "classic", reason: "switch" });
		const bodies = stubFetch();
		expect(await telemetry.sendTelemetryNow()).toEqual({ ok: true });
		const expected = {
			current: 0,
			classic: 1,
			switched_to_classic: 1,
			list_status: 0,
			list_tree: 0,
			window_days: 30,
		};
		expect(bodies).toHaveLength(1);
		expect(JSON.parse(bodies[0] as string).ui_layouts).toEqual(expected);
		expect(((await savedPayload()) as Record<string, unknown>).ui_layouts).toEqual(expected);
	});

	test("opted out: sendTelemetryNow and POST /telemetry/ping carry no ui_layouts, in the request or the saved payload", async () => {
		await svc.recordUiLayout({ identity: "rt2", layout: "classic", reason: "switch" });
		process.env.DO_NOT_TRACK = "1";
		const bodies = stubFetch();
		expect(await telemetry.sendTelemetryNow()).toEqual({ ok: true });
		const admin = await seedKey("ul-rt-admin", ["manage"]);
		const res = await app.request("/api/v1/telemetry/ping", {
			method: "POST",
			headers: bearer(admin.key),
		});
		expect(res.status).toBe(200);
		expect(bodies).toHaveLength(2);
		for (const body of bodies) {
			expect(body).not.toContain("ui_layouts");
			expect(body).toContain("installation_id");
		}
		expect(JSON.stringify(await savedPayload())).not.toContain("ui_layouts");
	});
});

describe("route classification", () => {
	test("/ui-layout is manage-only: in no observe read set and in no SCOPE_GRANTS entry", () => {
		const all: string[] = [...OBSERVE_READ_PATHS];
		let grants = 0;
		for (const grant of Object.values(SCOPE_GRANTS)) {
			for (const set of [grant.reads, grant.writes]) {
				for (const entry of set) {
					all.push(entry);
					grants++;
				}
			}
		}
		// Positive controls: the scan saw real entries, and a known grant is among them.
		expect(grants).toBeGreaterThan(10);
		expect(all).toContain("POST /sessions/:sessionId/acknowledge");
		expect(all.filter((entry) => entry.includes("ui-layout"))).toEqual([]);
		expect(OBSERVE_READ_PATHS.has("/ui-layout")).toBe(false);
	});
});
