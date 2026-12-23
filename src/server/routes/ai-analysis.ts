/**
 * Analysis report routes (AGEN-165). Mounted in the AI router (operator scope first: an observe or ingest key is
 * refused before any gate here, so a refusal never tells such a key whether a run or session exists).
 *
 *   GET  /ai/analysis/sessions            consented sessions the caller may read
 *   POST /ai/analysis/preview             coverage facts for a window, no model call
 *   POST /ai/analysis/runs                create (starts paid work)
 *   GET  /ai/analysis/runs                the caller's runs (list items and tombstones)
 *   GET  /ai/analysis/runs/:id            one run; the report body is human-only, `view=meta` is for keys (D17)
 *   POST /ai/analysis/runs/:id/cancel     a queued run only
 *
 * Create order: build, active, Labs, origin, body, limiter, shutdown, scope (D5), then the D12 transaction.
 * Reads need the build and the Labs flag only.
 */
import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
	ANALYSIS_MAX_SESSIONS,
	type AnalysisCandidateSession,
	type AnalysisPreview,
	type AnalysisRefusalBody,
	type AnalysisScopeSession,
} from "../../shared/analysis-report.js";
import type { AuthUser } from "../auth/middleware.js";
import { isJsonContentType } from "../auth/request-origin.js";
import {
	getRequestActor,
	getRequestMode,
	isHumanCaller,
	requireBrowserOriginGate,
} from "../auth/route-scope-policy.js";
import { getDb } from "../db/client.js";
import { sessions } from "../db/schema/index.js";
import { isShuttingDown } from "../drain-state.js";
import { getConsentStates, listConsentedSessions } from "../services/ai/analysis/consent.js";
import {
	ANALYSIS_LIST_LIMIT,
	type RunViewer,
	cancelQueuedRun,
	createRun,
	getRunForViewer,
	getRunMetaForViewer,
	getRunRow,
	listRunsForViewer,
	ownsRun,
	subjectOf,
	viewerOf,
} from "../services/ai/analysis/runs-store.js";
import { ANALYSIS_READS, countWindow, readSessionMeta } from "../services/ai/analysis/scope.js";
import {
	analysisRetryAfterSeconds,
	tryConsumeAnalysisCreate,
	tryConsumeAnalysisPreview,
} from "../services/analysis-request-limit.js";
import { logAdminAction } from "../services/audit-log.js";
import { canReadSession } from "../services/authorization.js";
import { isLabsFlagEnabled } from "../services/labs-service.js";
import { OwnTurnBusyError } from "../util/own-turn.js";
import { requireAiActive, requireAiBuild } from "./ai-gates.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const SHUTTING_DOWN_RETRY_AFTER_SECONDS = 5;
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const aiAnalysisRouter = new Hono();
aiAnalysisRouter.use("/ai/analysis/*", async (c, next) => {
	await next();
	c.header("Cache-Control", "no-store");
});

const STATUS: Partial<Record<AnalysisRefusalBody["error"], ContentfulStatusCode>> = {
	ai_disabled: 409,
	ai_paused: 409,
	analysis_disabled: 409,
	invalid_body: 400,
	too_many_sessions: 400,
	no_sessions: 400,
	session_not_found: 404,
	consent_missing: 409,
	rate_limited: 429,
	shutting_down: 503,
	busy: 503,
	human_required: 403,
	run_not_found: 404,
	not_queued: 409,
	run_in_progress: 409,
	daily_run_limit: 429,
};

function refuse(c: Context, body: AnalysisRefusalBody) {
	if (body.retryAfterSeconds !== undefined) c.header("Retry-After", String(body.retryAfterSeconds));
	return c.json(body, STATUS[body.error] ?? 400);
}

async function asContractRefusal(c: Context, gate: Response) {
	const { error } = (await gate.json()) as { error: "ai_disabled" | "ai_paused" };
	return refuse(c, { error });
}

async function requireLabs(c: Context) {
	if (await isLabsFlagEnabled("analysisReports")) return null;
	return refuse(c, { error: "analysis_disabled" });
}

/** Reads: the build and the Labs flag. */
async function readGates(c: Context): Promise<Response | null> {
	const build = await requireAiBuild(c);
	if (build) return asContractRefusal(c, build);
	return requireLabs(c);
}

function authUserOf(c: Context): AuthUser | undefined {
	return c.get("authUser") as AuthUser | undefined;
}

async function viewerFor(c: Context): Promise<{ viewer: RunViewer; subject: string }> {
	const mode = await getRequestMode(c);
	const actor = await getRequestActor(c, { mode });
	const keyId = authUserOf(c)?.keyId ?? null;
	return {
		viewer: viewerOf(actor, keyId, mode),
		subject: subjectOf({ userId: actor.userId, keyId }),
	};
}

const limitBody = bodyLimit({
	maxSize: MAX_BODY_BYTES,
	onError: (c) => c.json({ error: "payload_too_large" }, 413),
});

async function readJsonObject(c: Context): Promise<Record<string, unknown> | Response> {
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return c.json({ error: "unsupported_media_type" }, 415);
	}
	const body: unknown = await c.req.json().catch((error: unknown) => {
		if (error instanceof Error && error.name === "BodyLimitError") throw error;
		return null;
	});
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return refuse(c, { error: "invalid_body" });
	}
	return body as Record<string, unknown>;
}

interface WindowRequest {
	sessionIds: string[];
	from: Date;
	to: Date;
}

function parseInstant(value: unknown): Date | null {
	if (typeof value !== "string" || !ISO_Z.test(value)) return null;
	const at = new Date(value);
	return Number.isNaN(at.getTime()) ? null : at;
}

function parseWindowRequest(c: Context, body: Record<string, unknown>): WindowRequest | Response {
	const keys = Object.keys(body);
	if (keys.length !== 3 || !["sessionIds", "from", "to"].every((k) => keys.includes(k))) {
		return refuse(c, { error: "invalid_body" });
	}
	const { sessionIds, from, to } = body;
	if (!Array.isArray(sessionIds) || !sessionIds.every((s) => typeof s === "string" && s !== "")) {
		return refuse(c, { error: "invalid_body" });
	}
	const unique = [...new Set(sessionIds as string[])];
	if (unique.length === 0) return refuse(c, { error: "no_sessions" });
	if (unique.length > ANALYSIS_MAX_SESSIONS || unique.some((s) => s.length > 128)) {
		return refuse(c, {
			error: unique.length > ANALYSIS_MAX_SESSIONS ? "too_many_sessions" : "invalid_body",
		});
	}
	const start = parseInstant(from);
	const end = parseInstant(to);
	if (!start || !end || start >= end || end.getTime() - start.getTime() > MAX_WINDOW_MS) {
		return refuse(c, { error: "invalid_body" });
	}
	return { sessionIds: unique, from: start, to: end };
}

interface SessionRow {
	sessionId: string;
	ownerUserId: string | null;
	projectId: string | null;
}

/** Every named session must exist and be readable by the caller; one answer for both (no oracle). */
async function readableSessions(
	c: Context,
	ids: readonly string[],
): Promise<Map<string, SessionRow> | Response> {
	const actor = await getRequestActor(c);
	const found = await getDb()
		.select({
			sessionId: sessions.sessionId,
			ownerUserId: sessions.ownerUserId,
			projectId: sessions.projectId,
		})
		.from(sessions)
		.where(inArray(sessions.sessionId, [...ids]));
	const byId = new Map(
		found.map((r) => [
			r.sessionId,
			{
				sessionId: r.sessionId,
				ownerUserId: r.ownerUserId ?? null,
				projectId: r.projectId ?? null,
			},
		]),
	);
	for (const id of ids) {
		const row = byId.get(id);
		if (!row || !canReadSession(actor, row)) return refuse(c, { error: "session_not_found" });
	}
	return byId;
}

const busy = (c: Context) => refuse(c, { error: "busy", retryAfterSeconds: 1 });

// ── candidates ──────────────────────────────────────────────────────────────

aiAnalysisRouter.get("/ai/analysis/sessions", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const actor = await getRequestActor(c);
	const consented = await listConsentedSessions(actor, 200);
	const meta = await readSessionMeta(consented.map((s) => s.sessionId));
	const out: AnalysisCandidateSession[] = consented.map((s) => ({
		sessionId: s.sessionId,
		label: s.label,
		agentType: s.agentType,
		machine: meta.get(s.sessionId)?.machine ?? null,
		lastActivityAt: s.lastActivityAt,
		grantedAt: s.grantedAt,
	}));
	return c.json({ sessions: out });
});

// ── preview ─────────────────────────────────────────────────────────────────

aiAnalysisRouter.post("/ai/analysis/preview", limitBody, async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const body = await readJsonObject(c);
	if (body instanceof Response) return body;
	const parsed = parseWindowRequest(c, body);
	if (parsed instanceof Response) return parsed;

	const { subject } = await viewerFor(c);
	if (!tryConsumeAnalysisPreview(subject)) {
		return refuse(c, {
			error: "rate_limited",
			retryAfterSeconds: analysisRetryAfterSeconds("preview", subject),
		});
	}
	const readable = await readableSessions(c, parsed.sessionIds);
	if (readable instanceof Response) return readable;

	try {
		const [meta, states, counts] = await Promise.all([
			readSessionMeta(parsed.sessionIds),
			getConsentStates(parsed.sessionIds),
			countWindow(parsed.sessionIds, parsed.from, parsed.to),
		]);
		const preview: AnalysisPreview = {
			from: parsed.from.toISOString(),
			to: parsed.to.toISOString(),
			sessions: parsed.sessionIds.map((id) => {
				const m = meta.get(id);
				const n = counts.sessions.get(id);
				return {
					sessionId: id,
					label: m?.label ?? id,
					agentType: m?.agentType ?? "",
					machine: m?.machine ?? null,
					consented: states.get(id)?.valid === true,
					eventsInRange: n?.eventsInRange ?? 0,
					eventsInRangeCapped: n?.eventsInRangeCapped ?? false,
					windowBeyondScan: n?.windowBeyondScan ?? false,
					firstEventAt: n?.firstEventAt ?? null,
					lastEventAt: n?.lastEventAt ?? null,
				};
			}),
			reads: { ...ANALYSIS_READS },
		};
		return c.json(preview);
	} catch (error) {
		if (error instanceof OwnTurnBusyError) return busy(c);
		throw error;
	}
});

// ── create ──────────────────────────────────────────────────────────────────

aiAnalysisRouter.post("/ai/analysis/runs", limitBody, async (c) => {
	const build = await requireAiBuild(c);
	if (build) return asContractRefusal(c, build);
	const active = await requireAiActive(c);
	if (active) return asContractRefusal(c, active);
	const labs = await requireLabs(c);
	if (labs) return labs;
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const body = await readJsonObject(c);
	if (body instanceof Response) return body;
	const parsed = parseWindowRequest(c, body);
	if (parsed instanceof Response) return parsed;

	const { subject } = await viewerFor(c);
	if (!tryConsumeAnalysisCreate(subject)) {
		return refuse(c, {
			error: "rate_limited",
			retryAfterSeconds: analysisRetryAfterSeconds("create", subject),
		});
	}
	if (isShuttingDown()) {
		return refuse(c, {
			error: "shutting_down",
			retryAfterSeconds: SHUTTING_DOWN_RETRY_AFTER_SECONDS,
		});
	}

	const readable = await readableSessions(c, parsed.sessionIds);
	if (readable instanceof Response) return readable;
	const states = await getConsentStates(parsed.sessionIds);
	const unconsented = parsed.sessionIds.filter((id) => states.get(id)?.valid !== true);
	if (unconsented.length > 0)
		return refuse(c, { error: "consent_missing", sessionIds: unconsented });

	const meta = await readSessionMeta(parsed.sessionIds);
	const scope: AnalysisScopeSession[] = parsed.sessionIds.map((id, i) => ({
		sessionId: id,
		ordinal: i + 1,
		label: meta.get(id)?.label ?? id,
		agentType: meta.get(id)?.agentType ?? "",
		machine: meta.get(id)?.machine ?? null,
		projectId: readable.get(id)?.projectId ?? null,
	}));
	const authUser = authUserOf(c);
	const actor = await getRequestActor(c);
	const result = await createRun({
		subject,
		requestedByUserId: authUser?.userId ?? null,
		requestedByKeyId: authUser?.keyId ?? null,
		timeFrom: parsed.from.toISOString(),
		timeTo: parsed.to.toISOString(),
		scope,
	});
	if (!result.ok) {
		return refuse(c, { error: result.code === "schedule_conflict" ? "busy" : result.code });
	}
	logAdminAction("analysis_run_requested", actor, {
		runId: result.id,
		sessionCount: scope.length,
		keyId: authUser?.keyId ?? null,
	});
	const { kickAnalysisWorker } = await import("../services/ai/analysis/worker.js");
	kickAnalysisWorker();
	return c.json({ id: result.id, status: "queued" }, 202);
});

// ── reads ───────────────────────────────────────────────────────────────────

/** An admin reading someone else's run is on the record (xander F3): ids and subject, never content. */
async function auditAdminRead(
	c: Context,
	viewer: RunViewer,
	subject: string,
	fields: Record<string, unknown>,
) {
	if (viewer.mode !== "team" || viewer.role !== "admin") return;
	const actor = await getRequestActor(c);
	logAdminAction("analysis_admin_read", actor, { ...fields, readerSubject: subject });
}

aiAnalysisRouter.get("/ai/analysis/runs", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const { viewer, subject } = await viewerFor(c);
	const raw = Number(c.req.query("limit") ?? ANALYSIS_LIST_LIMIT);
	const limit =
		Number.isInteger(raw) && raw >= 1 && raw <= ANALYSIS_LIST_LIMIT ? raw : ANALYSIS_LIST_LIMIT;
	const kind = c.req.query("kind") ?? "report";
	if (kind !== "report" && kind !== "worklog") return refuse(c, { error: "invalid_body" });
	const runs = await listRunsForViewer(viewer, limit, kind);
	const others = runs.filter((r) => !r.mine).length;
	if (others > 0) await auditAdminRead(c, viewer, subject, { list: true, others });
	return c.json({ runs });
});

aiAnalysisRouter.get("/ai/analysis/runs/:id", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const meta = c.req.query("view") === "meta";
	const authUser = authUserOf(c);
	// The report body is for a signed-in person; a key reads the metadata projection only (D17).
	if (!meta && (authUser === undefined || !isHumanCaller(authUser))) {
		return refuse(c, { error: "human_required" });
	}
	const { viewer, subject } = await viewerFor(c);
	const runId = c.req.param("id");
	const row = await getRunRow(runId);
	if (!row || !ownsRun(viewer, row)) return refuse(c, { error: "run_not_found" });
	const view = await getRunForViewer(runId, viewer);
	if (!view) return refuse(c, { error: "run_not_found" });
	if (row.subject !== subject) {
		await auditAdminRead(c, viewer, subject, {
			runId,
			subject: row.subject,
			view: meta ? "meta" : "full",
		});
	}
	if (view.kind === "tombstone" || !meta) return c.json(view);
	const projection = await getRunMetaForViewer(runId, viewer);
	if (!projection || "tombstone" in projection) return c.json(view);
	return c.json(projection);
});

// ── cancel ──────────────────────────────────────────────────────────────────

aiAnalysisRouter.post("/ai/analysis/runs/:id/cancel", async (c) => {
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const { viewer } = await viewerFor(c);
	const runId = c.req.param("id");
	const row = await getRunRow(runId);
	if (!row || !ownsRun(viewer, row)) return refuse(c, { error: "run_not_found" });
	if (!(await cancelQueuedRun(runId))) return refuse(c, { error: "not_queued" });
	logAdminAction("analysis_run_cancelled", await getRequestActor(c), { runId });
	const view = await getRunForViewer(runId, viewer);
	return c.json(view);
});

export { aiAnalysisRouter };
