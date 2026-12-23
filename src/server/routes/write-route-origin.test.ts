/**
 * The other writes a page could be tricked into sending (template create, update, delete, duplicate; session
 * stop and retry) refuse a foreign Origin, and a cookie caller must prove the request is the page's own.
 * A key with no Origin passes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
} from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase } = await import("../db/client.js");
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
}
beforeEach(reset);
afterEach(reset);

function withHeaders(base: Headers, extra: Record<string, string>) {
	const h = new Headers(base);
	for (const [k, v] of Object.entries(extra)) h.set(k, v);
	return h;
}

const JSON_TYPE = { "Content-Type": "application/json" };
const template = JSON.stringify({
	name: "origin-test",
	agentType: "claude_code",
	cwd: "/tmp/origin-test",
	baseInstructions: "",
	taskPrompt: "",
	env: {},
	tags: [],
});

const writes = [
	{
		label: "create template",
		method: "POST",
		path: "/api/v1/templates",
		body: template,
		json: true,
	},
	{
		label: "update template",
		method: "PUT",
		path: "/api/v1/templates/nope",
		body: template,
		json: true,
	},
	{ label: "delete template", method: "DELETE", path: "/api/v1/templates/nope", json: false },
	{
		label: "duplicate template",
		method: "POST",
		path: "/api/v1/templates/nope/duplicate",
		json: false,
	},
	{ label: "stop session", method: "POST", path: "/api/v1/sessions/nope/stop", json: false },
	{ label: "retry session", method: "POST", path: "/api/v1/sessions/nope/retry", json: false },
] as const;

async function cookie() {
	return cookieHeadersFor((await seedLocalUser("wr-origin")).id);
}

describe("write routes a page could be tricked into sending", () => {
	for (const w of writes) {
		const send = (headers: Headers) =>
			app.request(w.path, {
				method: w.method,
				headers,
				body: "body" in w ? w.body : undefined,
			});

		test(`${w.label}: a foreign Origin is 403`, async () => {
			const res = await send(
				withHeaders(await cookie(), { ...JSON_TYPE, Origin: "https://evil.example" }),
			);
			expect(res.status).toBe(403);
		});

		if (!w.json) {
			test(`${w.label}: a cookie caller with neither Origin nor Sec-Fetch-Site is 403`, async () => {
				const res = await send(await cookie());
				expect(res.status).toBe(403);
				expect(((await res.json()) as { error: string }).error).toBe("bad_origin");
			});
		}

		test(`${w.label}: a cross-site cookie request is 403`, async () => {
			const res = await send(
				withHeaders(await cookie(), { ...JSON_TYPE, "Sec-Fetch-Site": "same-site" }),
			);
			expect(res.status).toBe(403);
		});

		test(`${w.label}: a same-origin cookie request and a Bearer key with no Origin get past the guard`, async () => {
			const same = await send(
				withHeaders(await cookie(), { ...JSON_TYPE, "Sec-Fetch-Site": "same-origin" }),
			);
			expect(same.status).not.toBe(403);
			expect(same.status).not.toBe(415);
			const { key } = await seedKey("wr-key", ["manage"]);
			const bearer = await send(withHeaders(bearerHeaders(key), JSON_TYPE));
			expect(bearer.status).not.toBe(403);
			expect(bearer.status).not.toBe(415);
		});
	}

	test("template create and update need a JSON body", async () => {
		for (const w of writes.filter((x) => x.json)) {
			const res = await app.request(w.path, {
				method: w.method,
				headers: withHeaders(await cookie(), {
					"Content-Type": "text/plain",
					"Sec-Fetch-Site": "same-origin",
				}),
				body: w.body,
			});
			expect(res.status).toBe(415);
		}
	});
});
