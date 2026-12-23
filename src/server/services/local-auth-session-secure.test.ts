/**
 * auth_sessions.cookie_secure: a server that issues Secure cookies never
 * accepts a session that wasn't recorded as issued Secure, whichever process
 * or release issued it. Real SQLite, no module mocks; `config` is flipped per
 * test the way other files flip `disableAuth`.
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
	TEST_PASSWORD,
	clearInstanceSettings,
	cookieHeadersFor,
	jsonRequest,
	seedLocalUser,
} from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { authSessions } = await import("../db/schema/index.js");
const { __resetSessionCookieLogForTests } = await import("../auth/session-cookie.js");
const { SESSION_COOKIE_NAME, hashToken, issueSession, reapExpiredSessions, resolveSessionByToken } =
	await import("./local-auth-service.js");
const { app } = await import("../app.js");
const { Hono } = await import("hono");
const { bridgeForwardauthSession } = await import("../auth/forwardauth-bridge.js");
const { authRouter } = await import("../routes/auth.js");

const mutableConfig = config as Record<string, unknown>;
const original = {
	isProduction: config.isProduction,
	insecureCookies: config.insecureCookies,
	allowSignup: config.allowSignup,
	disableAuth: config.disableAuth,
};

function secureConfig() {
	mutableConfig.isProduction = true;
	mutableConfig.insecureCookies = false;
}
function insecureConfig() {
	mutableConfig.isProduction = true;
	mutableConfig.insecureCookies = true;
}
function devConfig() {
	mutableConfig.isProduction = false;
	mutableConfig.insecureCookies = false;
}

beforeAll(async () => {
	await initializeDatabase();
});
async function reset() {
	mutableConfig.isProduction = original.isProduction;
	mutableConfig.insecureCookies = original.insecureCookies;
	mutableConfig.allowSignup = original.allowSignup;
	mutableConfig.disableAuth = original.disableAuth;
	__resetSessionCookieLogForTests();
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset);
afterEach(reset);
afterAll(reset);

/** A row exactly as a pre-migration build wrote it: no cookie_secure given, so it takes the default. */
async function insertPreMigrationRow(userId: string, expiresInMs = 60 * 60_000): Promise<string> {
	const token = `legacy-${crypto.randomUUID()}`;
	const now = new Date().toISOString();
	await getDb()
		.insert(authSessions)
		.values({
			tokenHash: hashToken(token),
			userId,
			expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
			createdAt: now,
			lastSeenAt: now,
		});
	return token;
}

async function rowFor(token: string) {
	const [row] = await getDb()
		.select()
		.from(authSessions)
		.where(eq(authSessions.tokenHash, hashToken(token)));
	return row;
}

describe("a row with no recorded cookie_secure (the pre-upgrade shape)", () => {
	test("is refused and deleted under a production config, and accepted outside it", async () => {
		const user = await seedLocalUser("upgrade");
		const token = await insertPreMigrationRow(user.id);
		expect((await rowFor(token))?.cookieSecure).toBe(false);

		devConfig();
		expect(await resolveSessionByToken(token)).not.toBeNull();
		expect(await rowFor(token)).toBeDefined();

		secureConfig();
		expect(await resolveSessionByToken(token)).toBeNull();
		expect(await rowFor(token)).toBeUndefined();
	});
});

describe("two writers", () => {
	test("a row issued under the insecure flag is refused once the server issues Secure cookies; a stricter row stays valid under the flag", async () => {
		const user = await seedLocalUser("writers");

		insecureConfig();
		const loose = await issueSession({ userId: user.id });
		expect((await rowFor(loose.token))?.cookieSecure).toBe(false);

		secureConfig();
		expect(await resolveSessionByToken(loose.token)).toBeNull();
		const strict = await issueSession({ userId: user.id });
		expect((await rowFor(strict.token))?.cookieSecure).toBe(true);
		expect(await resolveSessionByToken(strict.token)).not.toBeNull();

		insecureConfig();
		expect(await resolveSessionByToken(strict.token)).not.toBeNull();
	});
});

describe("nothing is half-done", () => {
	test("a throwing delete still refuses the session, and the failure line carries the code and a count", async () => {
		const user = await seedLocalUser("halfdone");
		const token = await insertPreMigrationRow(user.id);
		secureConfig();

		const lines: string[] = [];
		const warn = spyOn(console, "warn").mockImplementation((line: unknown) => {
			lines.push(String(line));
		});
		const db = getDb();
		const del = spyOn(db, "delete").mockImplementation((() => ({
			where: () => Promise.reject(Object.assign(new Error("disk full"), { code: "SQLITE_FULL" })),
		})) as never);
		try {
			expect(await resolveSessionByToken(token)).toBeNull();
		} finally {
			del.mockRestore();
			warn.mockRestore();
		}
		const failure = lines
			.map((l) => JSON.parse(l))
			.find((l) => l.kind === "session_cookie_retire_failed");
		expect(failure).toEqual({
			kind: "session_cookie_retire_failed",
			code: "SQLITE_FULL",
			count: 1,
		});
		// The row survived (the delete was stubbed), and it is refused again next time.
		expect(await rowFor(token)).toBeDefined();
		expect(await resolveSessionByToken(token)).toBeNull();
	});
});

describe("the reaper", () => {
	test("deletes an unexpired non-Secure row under a secure config, keeps a Secure one, and the retired row stays gone after the flag is turned on", async () => {
		const user = await seedLocalUser("reaper");
		const loose = await insertPreMigrationRow(user.id);
		secureConfig();
		const strict = await issueSession({ userId: user.id });

		expect(await reapExpiredSessions()).toBe(1);
		expect(await rowFor(loose)).toBeUndefined();
		expect(await rowFor(strict.token)).toBeDefined();

		insecureConfig();
		expect(await resolveSessionByToken(loose)).toBeNull();
	});

	test("keeps an unexpired non-Secure row under an insecure or non-production config", async () => {
		const user = await seedLocalUser("reaper-keep");
		const loose = await insertPreMigrationRow(user.id);
		insecureConfig();
		expect(await reapExpiredSessions()).toBe(0);
		devConfig();
		expect(await reapExpiredSessions()).toBe(0);
		expect(await rowFor(loose)).toBeDefined();
	});
});

describe("issuance covers every caller", () => {
	function tokenOf(res: Response): string {
		const header = res.headers
			.getSetCookie()
			.find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`));
		expect(header).toBeDefined();
		return (header as string).split(";")[0]?.slice(SESSION_COOKIE_NAME.length + 1) as string;
	}

	test("login, first-run signup, change-password and a bridge mint all record cookie_secure = true under a production config", async () => {
		secureConfig();
		const rows: Record<string, boolean | undefined> = {};

		const user = await seedLocalUser("issuer");
		const login = await app.request(
			"/api/v1/auth/login",
			jsonRequest("POST", { username: user.username, password: TEST_PASSWORD }),
		);
		expect(login.status).toBe(200);
		rows.login = (await rowFor(tokenOf(login)))?.cookieSecure;

		const change = await app.request(
			"/api/v1/auth/change-password",
			jsonRequest(
				"POST",
				{ currentPassword: TEST_PASSWORD, newPassword: "A-brand-new-Pass-77!" },
				await cookieHeadersFor(user.id),
			),
		);
		expect(change.status).toBe(200);
		rows.changePassword = (await rowFor(tokenOf(change)))?.cookieSecure;

		// First-run signup needs an install with no users.
		await resetIdentityState();
		mutableConfig.allowSignup = true;
		const signup = await app.request(
			"/api/v1/auth/signup",
			jsonRequest("POST", { username: "first-admin", password: "A-first-admin-Pass-77!" }),
		);
		expect(signup.status).toBe(201);
		rows.signup = (await rowFor(tokenOf(signup)))?.cookieSecure;

		// A bridge mint: the forwardauth trust secret is read from the environment and memoised on config.
		const secret = "issuance-test-secret-32-chars-long!";
		const priorSecret = process.env.FORWARDAUTH_TRUST_SECRET;
		process.env.FORWARDAUTH_TRUST_SECRET = secret;
		// biome-ignore lint/performance/noDelete: clear the memoised own property
		delete mutableConfig._forwardauthTrustSecret;
		try {
			const bridgeApp = new Hono();
			bridgeApp.use("*", bridgeForwardauthSession());
			bridgeApp.route("/api/v1", authRouter);
			const minted = await bridgeApp.request("/api/v1/auth/me", {
				headers: new Headers({
					"X-Authentik-Username": "bridge-user",
					"X-Authentik-Uid": "bridge-uid-1",
					"X-Authentik-Verify": secret,
				}),
			});
			rows.bridge = (await rowFor(tokenOf(minted)))?.cookieSecure;
		} finally {
			if (priorSecret === undefined) process.env.FORWARDAUTH_TRUST_SECRET = undefined;
			else process.env.FORWARDAUTH_TRUST_SECRET = priorSecret;
			// biome-ignore lint/performance/noDelete: clear the memoised own property
			delete mutableConfig._forwardauthTrustSecret;
		}

		// Population floor: all four callers are present; named member: change-password.
		expect(Object.keys(rows).sort()).toEqual(["bridge", "changePassword", "login", "signup"]);
		expect(rows.changePassword).toBe(true);
		expect(Object.values(rows)).toEqual([true, true, true, true]);
	});
});
