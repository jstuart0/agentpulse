/**
 * The Secure rule for `ap_session` cookies, and the rule for which stored
 * sessions a server accepts.
 *
 * A server that issues Secure cookies never accepts a session that wasn't
 * recorded as issued Secure (`auth_sessions.cookie_secure`), whichever process
 * or release issued it. Everything here is synchronous and reads `config` per
 * call, so tests can set it.
 */
import { config } from "../config.js";
import { isLoopbackHostHeader } from "./request-origin.js";

/** Should the session cookie carry the Secure attribute? */
export function sessionCookieSecure(): boolean {
	return config.isProduction && !config.insecureCookies;
}

/** Is AGENTPULSE_INSECURE_COOKIES actually changing behaviour? (Only a production build issues Secure cookies.) */
export function insecureCookiesInEffect(): boolean {
	return config.isProduction && config.insecureCookies;
}

/**
 * Does the cookie setup rule out team mode? True whenever cookies aren't Secure, so a development server
 * refuses it too. The one exemption is the test runner (`NODE_ENV=test`) with a non-production config, so
 * suites that switch to team mode keep working; a test of the refusal sets `NODE_ENV` to something else.
 */
export function cookiesBlockTeamMode(): boolean {
	if (sessionCookieSecure()) return false;
	return !(process.env.NODE_ENV === "test" && !config.isProduction);
}

/** A row is accepted unless this server issues Secure cookies and the row wasn't issued Secure. */
export function sessionRowAcceptable(row: { cookieSecure: boolean }): boolean {
	return !sessionCookieSecure() || row.cookieSecure;
}

/** Lines to print at boot, each as a warning. Empty when nothing needs saying. */
export function sessionCookieBootWarnings(): string[] {
	const lines: string[] = [];
	if (config.insecureCookies) {
		if (config.disableAuth) {
			lines.push("AGENTPULSE_INSECURE_COOKIES has no effect: DISABLE_AUTH=true.");
		} else if (!config.isProduction) {
			lines.push("AGENTPULSE_INSECURE_COOKIES has no effect outside production.");
		} else {
			lines.push(
				"AGENTPULSE_INSECURE_COOKIES=true: the sign-in cookie is sent without Secure, over plain HTTP. Anyone on the network path can take a session. Use it for solo mode on a trusted LAN only.",
			);
			if (config.publicUrl.startsWith("https://")) {
				lines.push("PUBLIC_URL is https; AGENTPULSE_INSECURE_COOKIES is probably not needed.");
			}
		}
	}
	if (!config.disableAuth && !config.isProduction && !isLoopbackHostHeader(config.host)) {
		lines.push(
			`NODE_ENV is not production, so session cookies are sent without Secure, and this server listens on ${config.host}. Run a production build to get Secure cookies.`,
		);
	}
	return lines;
}

// -- retirement log ----------------------------------------------------------

const LOG_INTERVAL_MS = 60_000;

let retiredSinceLine = 0;
let retiredLastLineAt = Number.NEGATIVE_INFINITY;
let failedSinceLine = 0;
let failedLastLineAt = Number.NEGATIVE_INFINITY;

/** Count a session refused because it wasn't issued Secure; logs at most one line a minute. */
export function noteSessionRetired(): void {
	retiredSinceLine++;
	const now = Date.now();
	if (now - retiredLastLineAt < LOG_INTERVAL_MS) return;
	retiredLastLineAt = now;
	console.warn(JSON.stringify({ kind: "session_cookie_retired", count: retiredSinceLine }));
	retiredSinceLine = 0;
}

/** Count a failed best-effort delete of a retired row; logs the error code only, at most one line a minute. */
export function noteSessionRetireFailed(err: unknown): void {
	failedSinceLine++;
	const now = Date.now();
	if (now - failedLastLineAt < LOG_INTERVAL_MS) return;
	failedLastLineAt = now;
	const e = err as { code?: unknown; name?: unknown } | null;
	const code = String(e?.code ?? e?.name ?? "unknown");
	console.warn(
		JSON.stringify({ kind: "session_cookie_retire_failed", code, count: failedSinceLine }),
	);
	failedSinceLine = 0;
}

/** Test seam: forget the rate-limit state. */
export function __resetSessionCookieLogForTests(): void {
	retiredSinceLine = 0;
	retiredLastLineAt = Number.NEGATIVE_INFINITY;
	failedSinceLine = 0;
	failedLastLineAt = Number.NEGATIVE_INFINITY;
}
