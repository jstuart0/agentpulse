/** A supervisor's reported platform is stored and later used to pick path rules, so only a plain token is accepted. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";

const { initializeDatabase } = await import("../db/client.js");
const { app } = await import("../app.js");
const { createSupervisorEnrollmentToken } = await import("../auth/supervisor-auth.js");

beforeAll(async () => {
	await initializeDatabase();
});
afterAll(() => {});

async function register(platform: unknown) {
	const { token } = await createSupervisorEnrollmentToken(
		`plat-${crypto.randomUUID()}`,
		null,
		null,
		null,
	);
	return app.request("/api/v1/supervisors/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			hostName: "plat-host",
			platform,
			arch: "x64",
			version: "1.0.0",
			enrollmentToken: token,
		}),
	});
}

describe("supervisor registration platform", () => {
	test("Node's platform names are accepted", async () => {
		for (const platform of ["darwin", "linux", "win32"]) {
			expect((await register(platform)).status).toBeLessThan(300);
		}
	});

	test("anything else is 400: path-like, upper-case, too long, spaced or not a string", async () => {
		for (const platform of ["C:\\x", "../etc", "Linux", "a".repeat(33), "mac os", 5, ["linux"]]) {
			const res = await register(platform);
			expect(res.status).toBe(400);
		}
	});
});
