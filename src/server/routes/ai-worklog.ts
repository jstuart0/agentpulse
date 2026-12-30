/**
 * Daily work log routes (AGEN-166). Mounted in the AI router beside the analysis report routes; the same operator
 * scope applies first, so an observe or ingest key is refused before any gate here.
 *
 *   GET  /ai/worklog/settings              the caller's on/off, zone and pending zone change
 *   PUT  /ai/worklog/settings              turn it on or off, set the zone
 *   GET  /ai/worklog/days?from&to          dates with a log or an attempt (at most 31 days)
 *   GET  /ai/worklog/days/:date            one day: the version in use, its tombstone, "no sessions" or nothing
 *   GET  /ai/worklog/days/:date/versions/:runId[?edit=]  one generated log or saved edit of that day
 *   POST /ai/worklog/days/:date/edits      save a new version of a log and put it in use
 *   PUT  /ai/worklog/days/:date/standing   choose which version is in use
 *   DELETE /ai/worklog/days/:date/edits/:editId?baseToken=<token>|none  remove one saved version
 *   POST /ai/worklog/days/:date/generate   the caller's own local yesterday, at most 5 times
 *
 * Every route is for a signed-in person: a key never reads or writes a log (the text is the person's work). An admin
 * in team mode may read another person's day with `?subject=user:<id>`, on the record, and may change nothing in it.
 * Reads need the build and the Labs flag; writes add the origin gate; generation adds the active-AI check and the
 * create limiter. Saving, choosing and deleting call no model, so a paused AI does not stop them.
 *
 * A failed statement of a save carries the whole text in its error, so the three version writes never let an
 * unexpected error reach the app's default handler, which would log it.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { WorklogRefusalBody } from "../../shared/analysis-worklog.js";
import type { AuthUser } from "../auth/middleware.js";
import { isJsonContentType } from "../auth/request-origin.js";
import {
	getRequestActor,
	getRequestMode,
	isHumanCaller,
	requireBrowserOriginGate,
} from "../auth/route-scope-policy.js";
import { config } from "../config.js";
import { isShuttingDown } from "../drain-state.js";
import { viewerOf } from "../services/ai/analysis/runs-store.js";
import {
	chooseWorklogVersion,
	deleteWorklogEdit,
	saveWorklogEdit,
} from "../services/ai/analysis/worklog-edits.js";
import {
	WorklogError,
	enqueueWorklogRun,
	getWorklogSettings,
	isDateString,
	listWorklogDays,
	saveWorklogSettings,
	worklogDayView,
	worklogSubject,
	worklogVersionView,
} from "../services/ai/analysis/worklog.js";
import {
	analysisRetryAfterSeconds,
	tryConsumeAnalysisCreate,
	tryConsumeWorklogWrite,
	worklogWriteRetryAfterSeconds,
} from "../services/analysis-request-limit.js";
import { logAdminAction } from "../services/audit-log.js";
import { isLabsFlagEnabled } from "../services/labs-service.js";
import { requireAiActive, requireAiBuild } from "./ai-gates.js";

const MAX_BODY_BYTES = 4 * 1024;
/** A full-size edit (64,000 UTF-16 units) is at most 384,000 bytes of JSON, plus the envelope. */
const MAX_EDIT_BODY_BYTES = 400 * 1024;
/** Run ids, edit ids and standing tokens. */
const ID = /^[A-Za-z0-9-]{1,64}$/;
/** How `baseToken=` says "there was no standing row" on a DELETE, which has no body. */
const NO_TOKEN = "none";
const DEFAULT_LIST_DAYS = 31;
const SUBJECT_PARAM = /^user:[A-Za-z0-9-]{1,64}$/;

const aiWorklogRouter = new Hono();
aiWorklogRouter.use("/ai/worklog/*", async (c, next) => {
	await next();
	c.header("Cache-Control", "no-store");
});

const STATUS: Partial<Record<WorklogRefusalBody["error"], ContentfulStatusCode>> = {
	ai_disabled: 409,
	ai_paused: 409,
	analysis_disabled: 409,
	worklog_disabled: 409,
	worklog_date_not_allowed: 409,
	worklog_manual_limit: 429,
	run_in_progress: 409,
	daily_run_limit: 429,
	invalid_timezone: 400,
	invalid_date: 400,
	invalid_body: 400,
	human_required: 403,
	not_owner: 403,
	rate_limited: 429,
	shutting_down: 503,
	busy: 503,
	bad_origin: 403,
	worklog_version_conflict: 409,
	worklog_version_gone: 409,
	worklog_version_not_found: 404,
	worklog_text_too_long: 400,
};

function refuse(c: Context, body: WorklogRefusalBody) {
	if (body.retryAfterSeconds !== undefined) c.header("Retry-After", String(body.retryAfterSeconds));
	return c.json(body, STATUS[body.error] ?? 400);
}

function refuseWorklog(c: Context, error: unknown) {
	if (!(error instanceof WorklogError)) throw error;
	return refuse(c, {
		error: error.code,
		...(error.code === "busy" ? { retryAfterSeconds: 1 } : {}),
	});
}

async function asContractRefusal(c: Context, gate: Response) {
	const { error } = (await gate.json()) as { error: "ai_disabled" | "ai_paused" };
	return refuse(c, { error });
}

async function readGates(c: Context): Promise<Response | null> {
	const build = await requireAiBuild(c);
	if (build) return asContractRefusal(c, build);
	if (await isLabsFlagEnabled("analysisReports")) return null;
	return refuse(c, { error: "analysis_disabled" });
}

function authUserOf(c: Context): AuthUser | undefined {
	return c.get("authUser") as AuthUser | undefined;
}

interface Caller {
	userId: string | null;
	subject: string;
	viewer: ReturnType<typeof viewerOf>;
}

/** A signed-in person, or a refusal. The log is never read or written through a key. */
async function personOr(c: Context): Promise<Caller | Response> {
	const authUser = authUserOf(c);
	if (authUser ? !isHumanCaller(authUser) : !config.disableAuth) {
		return refuse(c, { error: "human_required" });
	}
	const mode = await getRequestMode(c);
	const actor = await getRequestActor(c, { mode });
	const userId = actor.userId ?? null;
	return { userId, subject: worklogSubject(userId), viewer: viewerOf(actor, null, mode) };
}

/** `?subject=` names another person's log: only a team admin may, and only a person's own subject form. */
function targetSubject(c: Context, caller: Caller): { subject: string } | Response {
	const asked = c.req.query("subject");
	if (asked === undefined || asked === caller.subject) return { subject: caller.subject };
	if (
		!SUBJECT_PARAM.test(asked) ||
		caller.viewer.mode !== "team" ||
		caller.viewer.role !== "admin"
	) {
		return refuse(c, { error: "not_owner" });
	}
	return { subject: asked };
}

async function auditForeignRead(
	c: Context,
	caller: Caller,
	subject: string,
	fields: Record<string, unknown>,
) {
	if (subject === caller.subject) return;
	logAdminAction("analysis_admin_read", await getRequestActor(c), {
		...fields,
		subject,
		readerSubject: caller.subject,
	});
}

const bodyLimitOf = (maxSize: number) =>
	bodyLimit({ maxSize, onError: (c) => c.json({ error: "payload_too_large" }, 413) });
const limitBody = bodyLimitOf(MAX_BODY_BYTES);
const limitEditBody = bodyLimitOf(MAX_EDIT_BODY_BYTES);

/** The request body, or null when it isn't JSON; the size limit's own error passes through. */
function jsonBody(c: Context): Promise<unknown> {
	return c.req.json().catch((error: unknown) => {
		if (error instanceof Error && error.name === "BodyLimitError") throw error;
		return null;
	});
}

/** The body as an object with exactly these keys, else null. */
function exactKeys(body: unknown, keys: readonly string[]): Record<string, unknown> | null {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
	const given = Object.keys(body);
	if (given.length !== keys.length || !keys.every((key) => given.includes(key))) return null;
	return body as Record<string, unknown>;
}

const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isIdOrNull = (value: unknown): value is string | null => value === null || isId(value);

// ── settings ────────────────────────────────────────────────────────────────

aiWorklogRouter.get("/ai/worklog/settings", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	return c.json(await getWorklogSettings(caller.subject));
});

aiWorklogRouter.put("/ai/worklog/settings", limitBody, async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return c.json({ error: "unsupported_media_type" }, 415);
	}
	const body = exactKeys(await jsonBody(c), ["enabled", "timezone"]);
	if (!body) return refuse(c, { error: "invalid_body" });
	const { enabled, timezone } = body;
	if (typeof enabled !== "boolean" || typeof timezone !== "string" || timezone.length > 64) {
		return refuse(c, { error: "invalid_body" });
	}
	try {
		const saved = await saveWorklogSettings({
			subject: caller.subject,
			userId: caller.userId,
			enabled,
			timezone,
		});
		logAdminAction("worklog_settings_saved", await getRequestActor(c), { enabled, timezone });
		return c.json(saved);
	} catch (error) {
		return refuseWorklog(c, error);
	}
});

// ── reading days ────────────────────────────────────────────────────────────

aiWorklogRouter.get("/ai/worklog/days", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	const target = targetSubject(c, caller);
	if (target instanceof Response) return target;
	const today = new Date().toISOString().slice(0, 10);
	const to = c.req.query("to") ?? today;
	// Judged here because the default `from` is computed from it.
	if (!isDateString(to)) return refuse(c, { error: "invalid_date" });
	const from =
		c.req.query("from") ??
		new Date(Date.parse(`${to}T00:00:00Z`) - (DEFAULT_LIST_DAYS - 1) * 86_400_000)
			.toISOString()
			.slice(0, 10);
	try {
		await auditForeignRead(c, caller, target.subject, { list: true });
		const days = await listWorklogDays(target.subject, from, to, caller.viewer);
		return c.json({ days });
	} catch (error) {
		return refuseWorklog(c, error);
	}
});

aiWorklogRouter.get("/ai/worklog/days/:date", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	const target = targetSubject(c, caller);
	if (target instanceof Response) return target;
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	try {
		// `includesEdits`: this read can return the person's edited text.
		await auditForeignRead(c, caller, target.subject, { date, includesEdits: true });
		const view = await worklogDayView(target.subject, date, caller.viewer);
		return c.json(view);
	} catch (error) {
		return refuseWorklog(c, error);
	}
});

aiWorklogRouter.get("/ai/worklog/days/:date/versions/:runId", async (c) => {
	const gate = await readGates(c);
	if (gate) return gate;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	const target = targetSubject(c, caller);
	if (target instanceof Response) return target;
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	// Checked before the audit line, so nothing malformed is logged.
	const runId = c.req.param("runId");
	const editId = c.req.query("edit") ?? null;
	if (!isId(runId) || !isIdOrNull(editId)) return refuse(c, { error: "invalid_body" });
	try {
		await auditForeignRead(c, caller, target.subject, { date, runId, editId });
		return c.json(await worklogVersionView(target.subject, date, runId, editId, caller.viewer));
	} catch (error) {
		return refuseWorklog(c, error);
	}
});

// ── saving, choosing and deleting versions ──────────────────────────────────

/** The person changing their own log: never a key, never another person, an admin included. */
async function writerOr(c: Context): Promise<Caller | Response> {
	const gate = await readGates(c);
	if (gate) return gate;
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	const asked = c.req.query("subject");
	const nameless = caller.viewer.mode === "team" && caller.userId === null;
	if (nameless || (asked !== undefined && asked !== caller.subject)) {
		return refuse(c, { error: "not_owner" });
	}
	return caller;
}

function overWriteLimit(c: Context, caller: Caller): Response | null {
	if (tryConsumeWorklogWrite(caller.subject)) return null;
	return refuse(c, {
		error: "rate_limited",
		retryAfterSeconds: worklogWriteRetryAfterSeconds(caller.subject),
	});
}

/** An error's class or driver code as a short word, or null: anything else could be text. */
const logWord = (value: unknown): string | null =>
	typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : null;

/**
 * Runs a version write. A database error carries the statement's bound parameters, the person's text among them,
 * in its message, cause and `params`: only its class and code are logged, and the answer is fixed.
 */
async function contained(c: Context, write: () => Promise<Response>): Promise<Response> {
	try {
		return await write();
	} catch (error) {
		if (error instanceof WorklogError) return refuseWorklog(c, error);
		const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
		console.error(
			JSON.stringify({
				kind: "worklog_write_failed",
				level: "error",
				class: logWord((error as object | null)?.constructor?.name),
				code: logWord(failure?.cause?.code) ?? logWord(failure?.code),
			}),
		);
		return c.json({ error: "worklog_write_failed" }, 500);
	}
}

aiWorklogRouter.post("/ai/worklog/days/:date/edits", limitEditBody, async (c) => {
	const caller = await writerOr(c);
	if (caller instanceof Response) return caller;
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return c.json({ error: "unsupported_media_type" }, 415);
	}
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	const limited = overWriteLimit(c, caller);
	if (limited) return limited;
	const body = exactKeys(await jsonBody(c), ["runId", "baseToken", "text"]);
	if (!body) return refuse(c, { error: "invalid_body" });
	const { runId, baseToken, text } = body;
	if (!isId(runId) || !isIdOrNull(baseToken) || typeof text !== "string" || text.trim() === "") {
		return refuse(c, { error: "invalid_body" });
	}
	return contained(c, async () => {
		const saved = await saveWorklogEdit({
			subject: caller.subject,
			date,
			runId,
			baseToken,
			text,
			viewer: caller.viewer,
		});
		logAdminAction("worklog_edit_saved", await getRequestActor(c), {
			date,
			runId,
			editId: saved.editId,
			version: saved.version,
			chars: text.replace(/\r\n/g, "\n").length,
			prunedEditId: saved.prunedEditId,
		});
		const view = await worklogDayView(caller.subject, date, caller.viewer);
		return c.json({ ...view, writtenToken: saved.token }, 201);
	});
});

aiWorklogRouter.put("/ai/worklog/days/:date/standing", limitBody, async (c) => {
	const caller = await writerOr(c);
	if (caller instanceof Response) return caller;
	if (!isJsonContentType(c.req.header("Content-Type"))) {
		return c.json({ error: "unsupported_media_type" }, 415);
	}
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	const limited = overWriteLimit(c, caller);
	if (limited) return limited;
	const body = exactKeys(await jsonBody(c), ["runId", "editId", "baseToken"]);
	if (!body) return refuse(c, { error: "invalid_body" });
	const { runId, editId, baseToken } = body;
	if (!isId(runId) || !isIdOrNull(editId) || !isIdOrNull(baseToken)) {
		return refuse(c, { error: "invalid_body" });
	}
	return contained(c, async () => {
		const chosen = await chooseWorklogVersion({
			subject: caller.subject,
			date,
			runId,
			editId,
			baseToken,
			viewer: caller.viewer,
		});
		logAdminAction("worklog_version_chosen", await getRequestActor(c), { date, runId, editId });
		const view = await worklogDayView(caller.subject, date, caller.viewer);
		return c.json({ ...view, writtenToken: chosen.token });
	});
});

aiWorklogRouter.delete("/ai/worklog/days/:date/edits/:editId", async (c) => {
	const caller = await writerOr(c);
	if (caller instanceof Response) return caller;
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	const limited = overWriteLimit(c, caller);
	if (limited) return limited;
	const editId = c.req.param("editId");
	const baseToken = c.req.query("baseToken");
	if (!isId(editId) || !isId(baseToken)) return refuse(c, { error: "invalid_body" });
	return contained(c, async () => {
		const removed = await deleteWorklogEdit({
			subject: caller.subject,
			date,
			editId,
			baseToken: baseToken === NO_TOKEN ? null : baseToken,
		});
		logAdminAction("worklog_edit_deleted", await getRequestActor(c), {
			date,
			runId: removed.runId,
			editId,
			version: removed.version,
			wasInUse: removed.wasInUse,
		});
		const view = await worklogDayView(caller.subject, date, caller.viewer);
		return c.json({ ...view, writtenToken: removed.token });
	});
});

// ── generating a day ────────────────────────────────────────────────────────

aiWorklogRouter.post("/ai/worklog/days/:date/generate", async (c) => {
	const build = await requireAiBuild(c);
	if (build) return asContractRefusal(c, build);
	const active = await requireAiActive(c);
	if (active) return asContractRefusal(c, active);
	if (!(await isLabsFlagEnabled("analysisReports"))) {
		return refuse(c, { error: "analysis_disabled" });
	}
	const origin = await requireBrowserOriginGate(c, async () => {});
	if (origin instanceof Response) return origin;
	const caller = await personOr(c);
	if (caller instanceof Response) return caller;
	const date = c.req.param("date");
	if (!isDateString(date)) return refuse(c, { error: "invalid_date" });
	if (!tryConsumeAnalysisCreate(caller.subject)) {
		return refuse(c, {
			error: "rate_limited",
			retryAfterSeconds: analysisRetryAfterSeconds("create", caller.subject),
		});
	}
	if (isShuttingDown()) return refuse(c, { error: "shutting_down", retryAfterSeconds: 5 });
	try {
		const result = await enqueueWorklogRun({
			subject: caller.subject,
			userId: caller.userId,
			date,
			trigger: "manual",
			now: new Date(),
		});
		if (!result.ok) return refuse(c, { error: "busy", retryAfterSeconds: 1 });
		const actor = await getRequestActor(c);
		if ("noSessions" in result) {
			logAdminAction("worklog_generate_requested", actor, { date, noSessions: true });
			return c.json({ noSessions: true }, 200);
		}
		logAdminAction("worklog_generate_requested", actor, { date, runId: result.id });
		const { kickAnalysisWorker } = await import("../services/ai/analysis/worker.js");
		kickAnalysisWorker();
		return c.json({ id: result.id, status: "queued" }, 202);
	} catch (error) {
		return refuseWorklog(c, error);
	}
});

export { aiWorklogRouter };
