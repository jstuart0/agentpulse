/**
 * Analysis consent routes (AGEN-165, D3):
 *
 *   GET /sessions/:sessionId/analysis-consent
 *   PUT /sessions/:sessionId/analysis-consent  { consented: boolean }
 *
 * Mounted with the operator bundle. The GET is manage-only for keys and read-checked here (404 for a session the
 * caller can't read). The PUT is owner-checked in the handler, in this order: a foreign Origin, the body, the
 * session, authority (`not_owner`), then, for a grant only, the AI build, the Labs flag and a signed-in person.
 * A withdrawal needs no AI or Labs gate and works for any caller who passes authority. Consent is judged again
 * inside the grant's admin-lock transaction, so an owner change in flight refuses the grant (`owner_changed`).
 */
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AnalysisConsentState } from "../../shared/analysis-report.js";
import { type AuthUser, requireAuth } from "../auth/middleware.js";
import { isJsonContentType } from "../auth/request-origin.js";
import {
	getRequestActor,
	isHumanCaller,
	refuseBadOrigin,
	requireBrowserOriginGate,
	requireOperatorScope,
} from "../auth/route-scope-policy.js";
import { getDb } from "../db/client.js";
import { sessions } from "../db/schema/index.js";
import {
	ConsentRefusal,
	getConsentState,
	grantConsent,
	withdrawConsent,
} from "../services/ai/analysis/consent.js";
import { countFinishedReportsFor } from "../services/ai/analysis/runs-store.js";
import {
	consentRetryAfterSeconds,
	tryConsumeAnalysisConsentWrite,
} from "../services/analysis-request-limit.js";
import { logAdminAction } from "../services/audit-log.js";
import {
	NotOwnerError,
	assertCanWithdrawAnalysisConsent,
	canReadSession,
	mayGrantAnalysisConsent,
} from "../services/authorization.js";
import { isLabsFlagEnabled } from "../services/labs-service.js";
import { requireAiBuild } from "./ai-gates.js";

const MAX_BODY_BYTES = 1024;

const analysisConsentRouter = new Hono();
analysisConsentRouter.use("*", async (c, next) => {
	await next();
	c.header("Cache-Control", "no-store");
});
analysisConsentRouter.use("*", requireAuth());
analysisConsentRouter.use("*", requireOperatorScope());

function authUserOf(c: Context): AuthUser | undefined {
	return c.get("authUser") as AuthUser | undefined;
}

const SESSION_NOT_FOUND = { error: "session_not_found" } as const;

async function sessionOwner(sessionId: string): Promise<{ ownerUserId: string | null } | null> {
	const [row] = await getDb()
		.select({ ownerUserId: sessions.ownerUserId })
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	return row ? { ownerUserId: row.ownerUserId ?? null } : null;
}

async function wireState(
	sessionId: string,
	state: Awaited<ReturnType<typeof getConsentState>>,
): Promise<AnalysisConsentState> {
	return {
		affectedReports: state.consented ? await countFinishedReportsFor(sessionId) : 0,
		consented: state.consented,
		valid: state.valid,
		grantedAt: state.grantedAt,
		grantedByUserId: state.grantedByUserId,
	};
}

analysisConsentRouter.get("/sessions/:sessionId/analysis-consent", async (c) => {
	const sessionId = c.req.param("sessionId");
	const actor = await getRequestActor(c);
	const session = await sessionOwner(sessionId);
	if (!session || !canReadSession(actor, session)) return c.json(SESSION_NOT_FOUND, 404);
	return c.json(await wireState(sessionId, await getConsentState(sessionId)));
});

const limitBody = bodyLimit({
	maxSize: MAX_BODY_BYTES,
	onError: (c) => c.json({ error: "payload_too_large" }, 413),
});

async function readConsentBody(c: Context): Promise<boolean | Response> {
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return c.json({ error: "unsupported_media_type" }, 415);
	}
	const body: unknown = await c.req.json().catch((error: unknown) => {
		// bodyLimit's own failure carries the 413; only a parse failure is "not an object".
		if (error instanceof Error && error.name === "BodyLimitError") throw error;
		return null;
	});
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	const keys = Object.keys(body);
	const consented = (body as Record<string, unknown>).consented;
	if (keys.length !== 1 || typeof consented !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	return consented;
}

analysisConsentRouter.put("/sessions/:sessionId/analysis-consent", limitBody, async (c) => {
	// 1. A foreign Origin is refused for everyone; a grant adds the browser gate once the body says it is one.
	const foreign = refuseBadOrigin(c);
	if (foreign) return foreign;
	// 2. The body.
	const wanted = await readConsentBody(c);
	if (typeof wanted !== "boolean") return wanted;
	if (wanted) {
		const gate = await requireBrowserOriginGate(c, async () => {});
		if (gate instanceof Response) return gate;
	}
	// 3. The session: absent or unreadable is the same 404.
	const sessionId = c.req.param("sessionId");
	const actor = await getRequestActor(c);
	const session = await sessionOwner(sessionId);
	if (!session || !canReadSession(actor, session)) return c.json(SESSION_NOT_FOUND, 404);

	// Before the admin lock: a runaway caller can't queue grants and withdrawals behind it.
	const callerKey = actor.userId
		? `user:${actor.userId}`
		: `key:${authUserOf(c)?.keyId ?? "local"}`;
	if (!tryConsumeAnalysisConsentWrite(callerKey)) {
		const retryAfterSeconds = consentRetryAfterSeconds(callerKey);
		c.header("Retry-After", String(retryAfterSeconds));
		return c.json({ error: "rate_limited", retryAfterSeconds }, 429);
	}

	try {
		if (!wanted) {
			// 4. Authority: owner or admin, any caller. No AI or Labs gate.
			await assertCanWithdrawAnalysisConsent(actor, sessionId);
			await withdrawConsent(sessionId);
		} else {
			const mode = actor.mode ?? "solo";
			if (!mayGrantAnalysisConsent(actor, mode, session)) throw new NotOwnerError("session");
			// 5. A grant also needs the AI build, the Labs flag and a signed-in person.
			const build = await requireAiBuild(c);
			if (build) return build;
			if (!(await isLabsFlagEnabled("analysisReports"))) {
				return c.json({ error: "analysis_disabled" }, 409);
			}
			const caller = authUserOf(c);
			if (caller === undefined || !isHumanCaller(caller)) {
				return c.json({ error: "human_required" }, 403);
			}
			await grantConsent({
				sessionId,
				expectedOwnerUserId: session.ownerUserId,
				actor,
			});
		}
	} catch (error) {
		if (error instanceof NotOwnerError) return c.json({ error: "not_owner" }, 403);
		if (error instanceof ConsentRefusal) {
			return c.json({ error: error.code }, error.code === "owner_changed" ? 409 : 404);
		}
		throw error;
	}
	const authUser = authUserOf(c);
	logAdminAction("analysis_consent_changed", actor, {
		sessionId,
		consented: wanted,
		keyId: authUser?.keyId ?? null,
	});
	return c.json(await wireState(sessionId, await getConsentState(sessionId)));
});

export { analysisConsentRouter };
