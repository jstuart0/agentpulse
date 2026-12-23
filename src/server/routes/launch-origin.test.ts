/**
 * The two launch routes and the prompt route refuse a request a page on another site could send: a foreign
 * Origin, a browser marked cross-site by `Sec-Fetch-Site`, and a body that isn't declared JSON. A script with
 * a key and no Origin passes. Nothing is written when a request is refused.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import {
	buildQuickLaunchBody,
	buildQuickPreviewBody,
	defaultQuickLaunchForm,
} from "../../shared/quick-launch.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import { seedLaunchHost } from "../test-utils/launch-hosts.js";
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
const { launchRequests, supervisors, controlActions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");

const originalDisableAuth = config.disableAuth;
beforeAll(async () => {
	await initializeDatabase();
});
afterAll(() => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
});

async function reset() {
	(config as Record<string, unknown>).disableAuth = false;
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(launchRequests);
	await getDb().delete(controlActions);
	await getDb().delete(supervisors);
}
beforeEach(reset);
afterEach(reset);

const form = { ...defaultQuickLaunchForm("claude_code"), hostId: "ql-host", cwd: "/tmp/ql/a" };

function withHeaders(base: Headers, extra: Record<string, string>) {
	const h = new Headers(base);
	for (const [k, v] of Object.entries(extra)) h.set(k, v);
	return h;
}

const JSON_TYPE = { "Content-Type": "application/json" };
const launchRows = async () => (await getDb().select().from(launchRequests)).length;

async function launchBody() {
	const preview = await app.request("/api/v1/templates/preview", {
		method: "POST",
		headers: withHeaders((await bearerKey()).headers, JSON_TYPE),
		body: JSON.stringify(buildQuickPreviewBody(form)),
	});
	const { launchSpec } = (await preview.json()) as { launchSpec: never };
	return JSON.stringify(buildQuickLaunchBody(form, launchSpec, `quick-${crypto.randomUUID()}`));
}

async function bearerKey() {
	const { key } = await seedKey("ql-key", ["manage"]);
	return { headers: bearerHeaders(key) };
}

describe("POST /launches and POST /templates/preview", () => {
	const paths = ["/api/v1/templates/preview", "/api/v1/launches"] as const;

	async function bodyFor(path: (typeof paths)[number]) {
		return path === "/api/v1/launches"
			? await launchBody()
			: JSON.stringify(buildQuickPreviewBody(form));
	}

	test("a cookie request with a foreign Origin is refused and writes nothing", async () => {
		await seedLaunchHost();
		const user = await seedLocalUser("lo-origin");
		const cookie = await cookieHeadersFor(user.id);
		for (const path of paths) {
			const body = await bodyFor(path);
			const res = await app.request(path, {
				method: "POST",
				headers: withHeaders(cookie, { ...JSON_TYPE, Origin: "https://evil.example" }),
				body,
			});
			expect(res.status).toBe(403);
			expect(((await res.json()) as { error: string }).error).toBe("bad_origin");
		}
		expect(await launchRows()).toBe(0);
	});

	test("a cookie request with no Origin but Sec-Fetch-Site cross-site or same-site is refused", async () => {
		await seedLaunchHost();
		const user = await seedLocalUser("lo-site");
		const cookie = await cookieHeadersFor(user.id);
		for (const path of paths) {
			const body = await bodyFor(path);
			for (const site of ["cross-site", "same-site"]) {
				const res = await app.request(path, {
					method: "POST",
					headers: withHeaders(cookie, { ...JSON_TYPE, "Sec-Fetch-Site": site }),
					body,
				});
				expect(res.status).toBe(403);
			}
		}
		expect(await launchRows()).toBe(0);
	});

	test("a text/plain body is 415 and writes nothing", async () => {
		await seedLaunchHost();
		const user = await seedLocalUser("lo-plain");
		const cookie = await cookieHeadersFor(user.id);
		for (const path of paths) {
			const body = await bodyFor(path);
			const res = await app.request(path, {
				method: "POST",
				headers: withHeaders(cookie, { "Content-Type": "text/plain" }),
				body,
			});
			expect(res.status).toBe(415);
		}
		expect(await launchRows()).toBe(0);
	});

	test("a Bearer manage key with no Origin and JSON passes; a key is not judged on Sec-Fetch-Site", async () => {
		await seedLaunchHost();
		const { headers } = await bearerKey();
		const preview = await app.request("/api/v1/templates/preview", {
			method: "POST",
			headers: withHeaders(headers, JSON_TYPE),
			body: JSON.stringify(buildQuickPreviewBody(form)),
		});
		expect(preview.status).toBe(200);
		const created = await app.request("/api/v1/launches", {
			method: "POST",
			headers: withHeaders(headers, { ...JSON_TYPE, "Sec-Fetch-Site": "cross-site" }),
			body: await launchBody(),
		});
		expect(created.status).toBe(201);
		expect(await launchRows()).toBe(1);
	});

	test("the dashboard's own request (same-origin) is accepted", async () => {
		await seedLaunchHost();
		const user = await seedLocalUser("lo-same");
		const cookie = await cookieHeadersFor(user.id);
		const web = withHeaders(cookie, {
			...JSON_TYPE,
			Origin: "http://localhost",
			Host: "localhost",
			"Sec-Fetch-Site": "same-origin",
		});
		const res = await app.request("/api/v1/launches", {
			method: "POST",
			headers: web,
			body: await launchBody(),
		});
		expect(res.status).toBe(201);
		const none = await app.request("/api/v1/templates/preview", {
			method: "POST",
			headers: withHeaders(cookie, { ...JSON_TYPE, "Sec-Fetch-Site": "none" }),
			body: JSON.stringify(buildQuickPreviewBody(form)),
		});
		expect(none.status).toBe(200);
		expect(await launchRows()).toBe(1);
	});
});

describe("POST /sessions/:id/prompt (the shared check, unchanged)", () => {
	const post = (headers: Headers) =>
		app.request("/api/v1/sessions/nope/prompt", {
			method: "POST",
			headers,
			body: JSON.stringify({ prompt: "hi" }),
		});

	test("a cookie caller marked cross-site or same-site is refused and nothing is queued", async () => {
		const user = await seedLocalUser("pr-site");
		const cookie = await cookieHeadersFor(user.id);
		for (const site of ["cross-site", "same-site"]) {
			const res = await post(withHeaders(cookie, { ...JSON_TYPE, "Sec-Fetch-Site": site }));
			expect(res.status).toBe(403);
			expect(((await res.json()) as { error: string }).error).toBe("bad_origin");
		}
		expect(await getDb().select().from(controlActions)).toHaveLength(0);
	});

	test("same-origin and none get past the check", async () => {
		const user = await seedLocalUser("pr-ok");
		const cookie = await cookieHeadersFor(user.id);
		for (const site of ["same-origin", "none"]) {
			const res = await post(withHeaders(cookie, { ...JSON_TYPE, "Sec-Fetch-Site": site }));
			expect([403, 415]).not.toContain(res.status);
		}
	});

	test("a Bearer manage key is not refused on Sec-Fetch-Site", async () => {
		const { key } = await seedKey("pr-key", ["manage"]);
		const res = await post(
			withHeaders(bearerHeaders(key), { ...JSON_TYPE, "Sec-Fetch-Site": "cross-site" }),
		);
		expect([403, 415]).not.toContain(res.status);
	});

	test("with auth off, a Host that isn't loopback, an IP or allowlisted is refused; a loopback Host passes", async () => {
		(config as Record<string, unknown>).disableAuth = true;
		const refused = await post(
			withHeaders(new Headers(), { ...JSON_TYPE, Host: "rebind.example" }),
		);
		expect(refused.status).toBe(403);
		const ok = await post(withHeaders(new Headers(), { ...JSON_TYPE, Host: "localhost:3000" }));
		expect([403, 415]).not.toContain(ok.status);
	});

	test("a non-JSON body is 415", async () => {
		const { key } = await seedKey("pr-plain", ["manage"]);
		const res = await post(withHeaders(bearerHeaders(key), { "Content-Type": "text/plain" }));
		expect(res.status).toBe(415);
	});
});

test("solo mode is unaffected", async () => {
	await setStoredMode("solo");
	await seedLaunchHost();
	const { headers } = await bearerKey();
	const res = await app.request("/api/v1/templates/preview", {
		method: "POST",
		headers: withHeaders(headers, JSON_TYPE),
		body: JSON.stringify(buildQuickPreviewBody(form)),
	});
	expect(res.status).toBe(200);
});
