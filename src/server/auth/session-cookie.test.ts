import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

const { config } = await import("../config.js");
const {
	__resetSessionCookieLogForTests,
	insecureCookiesInEffect,
	noteSessionRetired,
	sessionCookieBootWarnings,
	sessionCookieSecure,
	sessionRowAcceptable,
} = await import("./session-cookie.js");

const mutable = config as Record<string, unknown>;
const KEYS = ["isProduction", "insecureCookies", "disableAuth", "publicUrl", "host"] as const;
const saved: Record<string, unknown> = {};
for (const key of KEYS) saved[key] = mutable[key];

beforeEach(() => {
	for (const key of KEYS) mutable[key] = saved[key];
	mutable.disableAuth = false;
	mutable.insecureCookies = false;
	mutable.isProduction = true;
	mutable.host = "127.0.0.1";
	mutable.publicUrl = "http://localhost:3000";
	__resetSessionCookieLogForTests();
});
afterEach(() => {
	for (const key of KEYS) mutable[key] = saved[key];
});

describe("the Secure rule over isProduction x insecureCookies", () => {
	const cases: Array<{ prod: boolean; flag: boolean; secure: boolean; effect: boolean }> = [
		{ prod: true, flag: false, secure: true, effect: false },
		{ prod: true, flag: true, secure: false, effect: true },
		{ prod: false, flag: false, secure: false, effect: false },
		{ prod: false, flag: true, secure: false, effect: false },
	];
	for (const { prod, flag, secure, effect } of cases) {
		test(`isProduction=${prod} insecureCookies=${flag}`, () => {
			mutable.isProduction = prod;
			mutable.insecureCookies = flag;
			expect(sessionCookieSecure()).toBe(secure);
			expect(insecureCookiesInEffect()).toBe(effect);
			// A Secure row is always acceptable; a non-Secure row only where Secure isn't issued.
			expect(sessionRowAcceptable({ cookieSecure: true })).toBe(true);
			expect(sessionRowAcceptable({ cookieSecure: false })).toBe(!secure);
		});
	}
});

describe("sessionCookieBootWarnings", () => {
	test("nothing to say for a plain production server", () => {
		expect(sessionCookieBootWarnings()).toEqual([]);
	});

	test("the flag with DISABLE_AUTH has no effect", () => {
		mutable.insecureCookies = true;
		mutable.disableAuth = true;
		expect(sessionCookieBootWarnings()).toEqual([
			"AGENTPULSE_INSECURE_COOKIES has no effect: DISABLE_AUTH=true.",
		]);
	});

	test("the flag outside production has no effect", () => {
		mutable.insecureCookies = true;
		mutable.isProduction = false;
		expect(sessionCookieBootWarnings()).toEqual([
			"AGENTPULSE_INSECURE_COOKIES has no effect outside production.",
		]);
	});

	test("in effect: one warning about plain HTTP", () => {
		mutable.insecureCookies = true;
		const lines = sessionCookieBootWarnings();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("without Secure, over plain HTTP");
		expect(lines[0]).toContain("trusted LAN only");
	});

	test("in effect with an https PUBLIC_URL adds the probably-not-needed line", () => {
		mutable.insecureCookies = true;
		mutable.publicUrl = "https://agentpulse.example.com";
		const lines = sessionCookieBootWarnings();
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("PUBLIC_URL is https");
	});

	test("auth on, not production, listening beyond loopback warns, naming the host", () => {
		mutable.isProduction = false;
		mutable.host = "0.0.0.0";
		const lines = sessionCookieBootWarnings();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("listens on 0.0.0.0");
	});

	test("the same on loopback does not warn", () => {
		mutable.isProduction = false;
		mutable.host = "127.0.0.1";
		expect(sessionCookieBootWarnings()).toEqual([]);
	});

	test("team mode with cookies that aren't Secure warns, whatever the bind address", () => {
		const TEAM_LINE =
			"Team mode is on, but session cookies are not Secure, so sessions are sent over plain HTTP and anyone on the network path can take one. Serve AgentPulse over HTTPS from a production build.";
		mutable.isProduction = false;
		mutable.host = "127.0.0.1";
		expect(sessionCookieBootWarnings("team")).toEqual([TEAM_LINE]);
		mutable.host = "0.0.0.0";
		expect(sessionCookieBootWarnings("team")).toContain(TEAM_LINE);
		mutable.isProduction = true;
		mutable.insecureCookies = true;
		expect(sessionCookieBootWarnings("team")).toContain(TEAM_LINE);
	});

	test("team mode with Secure cookies, and solo mode, do not get the team line", () => {
		expect(sessionCookieBootWarnings("team")).toEqual([]);
		mutable.isProduction = false;
		mutable.host = "127.0.0.1";
		expect(sessionCookieBootWarnings("solo")).toEqual([]);
	});

	test("DISABLE_AUTH silences the non-production listen warning", () => {
		mutable.isProduction = false;
		mutable.host = "0.0.0.0";
		mutable.disableAuth = true;
		expect(sessionCookieBootWarnings()).toEqual([]);
	});
});

describe("the retirement log", () => {
	test("two retirements inside a minute give one line; the next line after the minute counts both held ones", () => {
		const lines: string[] = [];
		const warn = spyOn(console, "warn").mockImplementation((line: unknown) => {
			lines.push(String(line));
		});
		let now = 1_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			noteSessionRetired();
			now += 1_000;
			noteSessionRetired();
			expect(lines.map((l) => JSON.parse(l))).toEqual([
				{ kind: "session_cookie_retired", count: 1 },
			]);
			now += 60_000;
			noteSessionRetired();
		} finally {
			clock.mockRestore();
			warn.mockRestore();
		}
		expect(lines.map((l) => JSON.parse(l))).toEqual([
			{ kind: "session_cookie_retired", count: 1 },
			{ kind: "session_cookie_retired", count: 2 },
		]);
	});
});
