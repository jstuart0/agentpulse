import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthUser, getAuthUser, requireAuth } from "../auth/middleware.js";
import { refuseUnsafeJsonMutation, requireOperatorScope } from "../auth/route-scope-policy.js";
import { collectsUiLayouts } from "../services/telemetry.js";
import {
	UI_LAYOUTS,
	UI_LAYOUT_REASONS,
	UI_SESSION_LISTS,
	type UiLayout,
	type UiLayoutReason,
	type UiSessionList,
	recordUiLayout,
} from "../services/ui-layout-reports.js";
import { FixedWindowCounter } from "../services/util/fixed-window-counter.js";

/**
 * POST /ui-layout: the browser says which layout (Classic or Current) it is showing, so the instance can count
 * how many people use each. Manage-only like the rest of the operator bundle (a signed-in person or a manage
 * key; observe, ingest and respond keys get 403), in no SCOPE_GRANTS entry; no MCP tool wraps it.
 *
 * Order: body limit (1 KiB), foreign Origin / cross-site / non-JSON refused, body must be `{layout, reason}` (and, for
 * Current, an optional `sessionList`), the opt-out (204, nothing stored), the two limits (429 with Retry-After), then the write.
 * The identity is `users.id`, else the API key id, else `local` with auth off: an auth-off instance reports as
 * one person. A report over the 10,000-row cap is dropped and counted; the answer is still 204, since the
 * client ignores every outcome.
 */
const uiLayoutRouter = new Hono();
uiLayoutRouter.use("*", requireAuth());
uiLayoutRouter.use("*", requireOperatorScope());

export const UI_LAYOUT_BODY_LIMIT_BYTES = 1024;
export const UI_LAYOUT_CALLER_LIMIT_PER_MINUTE = 10;
export const UI_LAYOUT_GLOBAL_LIMIT_PER_MINUTE = 600;
const WINDOW_MS = 60_000;
const GLOBAL_SUBJECT = "ui-layout";
const AUTH_OFF_IDENTITY = "local";

const callerLimiter = new FixedWindowCounter(WINDOW_MS);
const globalLimiter = new FixedWindowCounter(WINDOW_MS);

/** Test only: forgets the spent budgets. */
export function resetUiLayoutLimitsForTests(): void {
	callerLimiter.reset();
	globalLimiter.reset();
}

/** Test only: both limiters' clock (null restores the real one). */
export function setUiLayoutLimiterClockForTests(clock: (() => number) | null): void {
	callerLimiter.setClock(clock);
	globalLimiter.setClock(clock);
}

function identityOf(user: AuthUser | null | undefined): string {
	return user?.userId ?? user?.keyId ?? AUTH_OFF_IDENTITY;
}

/**
 * The body, or null unless it is `{layout, reason}` with known values, plus an optional `sessionList` ("status" or
 * "tree", or null) that only a Current report may carry: no other key, no other value.
 */
function parseBody(
	value: unknown,
): { layout: UiLayout; reason: UiLayoutReason; sessionList: UiSessionList | null } | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	if (!keys.includes("layout") || !keys.includes("reason")) return null;
	if (keys.some((k) => k !== "layout" && k !== "reason" && k !== "sessionList")) return null;
	const { layout, reason, sessionList = null } = value as Record<string, unknown>;
	if (!UI_LAYOUTS.includes(layout as UiLayout)) return null;
	if (!UI_LAYOUT_REASONS.includes(reason as UiLayoutReason)) return null;
	if (sessionList !== null && !UI_SESSION_LISTS.includes(sessionList as UiSessionList)) return null;
	if (sessionList !== null && layout !== "current") return null;
	return {
		layout: layout as UiLayout,
		reason: reason as UiLayoutReason,
		sessionList: sessionList as UiSessionList | null,
	};
}

uiLayoutRouter.post(
	"/ui-layout",
	bodyLimit({
		maxSize: UI_LAYOUT_BODY_LIMIT_BYTES,
		onError: (c) => c.json({ error: "payload_too_large" }, 413),
	}),
	async (c: Context) => {
		const unsafe = refuseUnsafeJsonMutation(c);
		if (unsafe) return unsafe;

		let raw: unknown;
		try {
			raw = await c.req.json();
		} catch (err) {
			if (err instanceof SyntaxError) return c.json({ error: "invalid_body" }, 400);
			throw err;
		}
		const body = parseBody(raw);
		if (!body) return c.json({ error: "invalid_body" }, 400);

		// Opted out (DO_NOT_TRACK, AGENTPULSE_TELEMETRY=off or AGENTPULSE_TELEMETRY_UI_LAYOUTS=off, read from the
		// environment, so it takes a restart): nothing is stored and nothing is counted.
		if (!collectsUiLayouts()) return c.body(null, 204);

		const identity = identityOf(
			(c.get("authUser") as AuthUser | undefined) ?? (await getAuthUser(c)),
		);
		const globalWindow = globalLimiter.tryReserve(
			GLOBAL_SUBJECT,
			UI_LAYOUT_GLOBAL_LIMIT_PER_MINUTE,
		);
		if (globalWindow === null)
			return rateLimited(c, globalLimiter.msUntilWindowEnds(GLOBAL_SUBJECT));
		if (!callerLimiter.tryConsume(identity, UI_LAYOUT_CALLER_LIMIT_PER_MINUTE)) {
			globalLimiter.refund(GLOBAL_SUBJECT, globalWindow);
			return rateLimited(c, callerLimiter.msUntilWindowEnds(identity));
		}

		try {
			await recordUiLayout({ identity, ...body });
		} catch (err) {
			// The client ignores every outcome. The log line names the error class only: a failed statement's
			// message carries its bound parameters, which include the identity.
			console.error(
				"[ui-layout] store failed:",
				err instanceof Error ? err.constructor.name : typeof err,
			);
		}
		return c.body(null, 204);
	},
);

function rateLimited(c: Context, waitMs: number) {
	c.header("Retry-After", String(Math.max(1, Math.ceil(waitMs / 1000))));
	return c.json({ error: "rate_limited" }, 429);
}

export { uiLayoutRouter };
