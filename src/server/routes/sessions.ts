import { and, asc, desc, eq, gt, lt, lte } from "drizzle-orm";
import type { Context, Next } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { AGENT_TYPES } from "../../shared/constants.js";
import { MAX_DETAIL_IDS } from "../../shared/file-changes.js";
import {
	type HostFilterEcho,
	type HostScope,
	hostFilterEcho,
	parseHostParam,
	resolveHostScope,
} from "../../shared/machine-scope.js";
import {
	type OwnerScope,
	type OwnerScopeEcho,
	ownerScopeEcho,
	parseOwnerParam,
	resolveOwnerScope,
} from "../../shared/owner-scope.js";
import { parseForkOptionsRequest } from "../../shared/session-resume.js";
import {
	ACTIVE_OPERATIONAL_STATUSES,
	type ActiveOperationalStatus,
	DEFAULT_RECENT_WINDOW,
	RECENT_WINDOWS,
	type RecentWindow,
	SESSION_LIST_TABS,
	type SessionListTab,
	isRecentWindow,
} from "../../shared/session-state.js";
import type { SessionStatus } from "../../shared/types.js";
import { actorFromAuthUser } from "../auth/actor.js";
import { type AuthUser, requireAuth } from "../auth/middleware.js";
import { OwnerDisabledError, OwnerNotFoundError } from "../auth/owner-state.js";
import { isJsonContentType, isTrustedHostWhenAuthOff } from "../auth/request-origin.js";
import {
	callerHasManageScope,
	getRequestActor,
	getRequestMode,
	isHumanCaller,
	refuseBadOrigin,
	refuseUnsafeBodylessMutation,
	refuseUnsafeJsonMutation,
	requireBrowserOriginGate,
	requireOperatorScope,
} from "../auth/route-scope-policy.js";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { events, sessions, users } from "../db/schema/index.js";
import { MAX_EVENT_ID } from "../db/sql-helpers.js";
import { withTransaction } from "../db/with-transaction.js";
import { hookRateLimit } from "../middleware/hook-rate-limit.js";
import { logAdminAction } from "../services/audit-log.js";
import {
	NotOwnerError,
	assertCanArchiveSession,
	assertCanBindSession,
	assertCanDeleteSession,
	assertCanEditSessionNotes,
	assertCanPinSession,
	assertCanRenameSession,
	bindIngestKey,
	canReadSession,
	judgeForeignKeyWrite,
} from "../services/authorization.js";
import { BindRefusal } from "../services/bind-refusal.js";
import {
	ControlBusyError,
	ForkOptionsHostNotYoursError,
	HostGoneError,
	HostOfflineError,
	HostUpgradeRequiredError,
	HumanRequiredError,
	InterruptNotSupportedError,
	LaunchMismatchError,
	ManagedStateNotContinuableError,
	NoTurnRunningError,
	NothingToStopError,
	PromptUnsafeError,
	SessionNotFoundError,
	SessionNotManagedError,
	StopNotSupportedError,
	listControlActionsForSession,
	queueInterruptAction,
	queuePromptAction,
	queueStopAction,
	redactControlAction,
	retryLaunchForSession,
} from "../services/control-actions.js";
import { compactEvent } from "../services/event-compact.js";
import { toSessionEventDtos } from "../services/event-dto.js";
import { readFileChangeDetail, readFileChangeIndex } from "../services/file-changes/reader.js";
import { notifySessionUpdated } from "../services/notifier.js";
import { cancelSettle } from "../services/push/turn-settle.js";
import { readServiceKeyLists } from "../services/service-key-lists.js";
import { isServiceKeyRow } from "../services/service-keys.js";
import { tryConsumeSessionBind } from "../services/session-bind-limit.js";
import { bindObservedSession, queueSessionResume } from "../services/session-binding.js";
import {
	type SessionDetailRead,
	getSessionDetail,
	getSessionName,
} from "../services/session-detail.js";
import {
	sessionInterruptRetryAfterSeconds,
	tryConsumeSessionInterrupt,
} from "../services/session-interrupt-limit.js";
import { changeSessionOwner } from "../services/session-owner-admin.js";
import {
	type SessionListField,
	acknowledgeSession,
	applyNativeName,
	emptyStats,
	emptyStatsByHost,
	emptyStatsByOwner,
	getSession,
	getSessionCards,
	getSessionSummaries,
	getSessions,
	getStats,
	getStatsByHost,
	getStatsByOwner,
	isSessionListField,
	renameSession,
	resetNameSource,
	unacknowledgeSession,
} from "../services/session-tracker.js";
import { canReadUsage } from "../services/session-usage-access.js";
import {
	USAGE_AGGREGATE_DEFAULT_DAYS,
	getUsageAggregate,
} from "../services/session-usage-aggregate.js";
import { bumpUsageAccessVersion } from "../services/session-usage-version.js";
import { resetUsage, usageDetailFor, usageSummariesFor } from "../services/session-usage.js";
import { openWatcherSessionIds } from "../services/watcher-open.js";
import { computeChecksum } from "../util/checksum.js";
import { OwnTurnBusyError } from "../util/own-turn.js";
import { InvalidAgentTypeQueryError, parseAgentTypeQuery } from "./agent-type-query.js";
import { mayChangeSession, refuseUnlessMayChange } from "./decision-context.js";
import { incrementIngestForeignKeyDropped } from "./ingest-counters.js";

// AGEN: a generous cap for a human-typed search term — long enough that no
// legitimate dashboard search ever hits it, short enough that a caller
// can't force an arbitrarily large pattern through the LIKE/ILIKE planner.
const SESSIONS_QUERY_MAX_LENGTH = 200;

// A page is at most as many rows as the operational candidate scan holds, and an
// offset past a million is not a page anyone reads.
const MAX_LIST_LIMIT = 5000;
const MAX_LIST_OFFSET = 1_000_000;
const DEFAULT_LIST_LIMIT = 50;
// A refusal echoes the offending value, but never more than a short prefix of it.
const MAX_ECHOED_VALUE_LENGTH = 64;

const echoed = (value: string | undefined): string | undefined =>
	value === undefined ? undefined : value.slice(0, MAX_ECHOED_VALUE_LENGTH);

/** A non-negative integer query value within bounds; absent or empty is the default, anything else null. */
function parseBoundedInt(
	raw: string | undefined,
	fallback: number,
	min: number,
	max: number,
): number | null {
	if (raw === undefined || raw === "") return fallback;
	if (!/^[0-9]{1,9}$/.test(raw)) return null;
	const value = Number(raw);
	return value >= min && value <= max ? value : null;
}

/** A `beforeId` query value as the id to read below, clamped to the column's range; null when invalid. */
function parseBeforeId(raw: string): number | null {
	if (!/^[0-9]{1,15}$/.test(raw) || Number(raw) < 1) return null;
	return Math.min(Number(raw), MAX_EVENT_ID);
}

/** 1 to `MAX_DETAIL_IDS` distinct event ids, comma separated; null when the list is anything else. */
function parseEventIds(raw: string | undefined): number[] | null {
	const parts = (raw ?? "").split(",");
	if (parts.length > MAX_DETAIL_IDS) return null;
	const ids = new Set<number>();
	for (const part of parts) {
		const id = /^[0-9]{1,10}$/.test(part) ? Number(part) : 0;
		if (id < 1 || id > MAX_EVENT_ID || ids.has(id)) return null;
		ids.add(id);
	}
	return [...ids];
}
/** Events the detail embeds when `eventsLimit` isn't given, and the most it will. */
const DEFAULT_DETAIL_EVENTS = 500;
/** Events a compact detail embeds when `eventsLimit` isn't given. */
const DEFAULT_COMPACT_DETAIL_EVENTS = 50;

/** A flag query value: absent, empty or "false" is off, "true" is on, anything else null. */
function parseFlagParam(raw: string | undefined): boolean | null {
	if (raw === undefined || raw === "" || raw === "false") return false;
	return raw === "true" ? true : null;
}

/** The parts of the session detail a caller may leave out with `omit`. */
const DETAIL_OMITTABLE = [
	"events",
	"controlActions",
	"reportedByKey",
	"claudeMd",
	"notes",
] as const;
type DetailOmittable = (typeof DETAIL_OMITTABLE)[number];

/** The `omit` list, or the first entry that names nothing omittable. */
function parseDetailOmit(
	values: string[] | undefined,
): { omit: ReadonlySet<DetailOmittable> } | { invalid: string } {
	const omit = new Set<DetailOmittable>();
	for (const entry of (values ?? []).flatMap((value) => value.split(","))) {
		const name = entry.trim();
		if (name === "") continue;
		if (!(DETAIL_OMITTABLE as readonly string[]).includes(name)) return { invalid: name };
		omit.add(name as DetailOmittable);
	}
	return { omit };
}

const sessionsRouter = new Hono();
sessionsRouter.use("*", requireAuth());
// Session data is operator-only. Ingest keys must not list session history,
// read event timelines, or mutate session state (rename, notes, archive).
// Relay users must use a manage-scoped key (see scripts/setup-relay.sh).
// requireOperatorScope() additionally recognizes observe-scoped keys on the
// read-only routes in OBSERVE_READ_PATHS (list, detail, timeline, event
// context, claude-md); mutating routes and control-actions stay manage-only.
sessionsRouter.use("*", requireOperatorScope());

type SessionAssertion = typeof assertCanDeleteSession;

/** A refused takeover (or the refusal of something a takeover is in the way of): the code, and the status it carries. */
function refusedBind(c: Context, refusal: BindRefusal): Response {
	return c.json({ error: refusal.code }, refusal.status as ContentfulStatusCode);
}

/**
 * Team mode: archive, rename, pin, notes, the stored CLAUDE.md and delete need the session's owner or an
 * admin (an unowned session is open to any member). Returns the 403
 * not_owner response when refused, null to carry on. Solo never refuses.
 */
async function refuseUnlessOwnerOrAdmin(
	c: Context,
	sessionId: string,
	assertAllowed: SessionAssertion,
): Promise<Response | null> {
	try {
		await assertAllowed(await getRequestActor(c), sessionId);
		return null;
	} catch (err) {
		if (err instanceof NotOwnerError) return c.json({ error: "not_owner" }, 403);
		// Delete and archive are refused while a takeover of the session is open.
		if (err instanceof BindRefusal) return refusedBind(c, err);
		throw err;
	}
}

/**
 * What an agent-reported write needs to do once it knows it applied: bind the
 * posting service key as the session's ingest key, when the hook rule accepted
 * it only on that condition.
 */
type AgentNameAdmission = { refusal: Response } | { refusal: null; bindKeyId: string | null };

/**
 * An agent-reported name (native-name, or a rename with source "sync") follows
 * the hook path's rule in team mode. A key that is foreign to an owned session
 * is dropped with a 200 and counted, same as a hook event; a signed-in human
 * can't use the agent route to rename a session they couldn't rename directly
 * (owner or admin). A refusal is the response to send; otherwise carry on, and
 * bind `bindKeyId` (if any) only when the name was actually applied.
 */
async function admitAgentName(
	c: Context,
	sessionId: string,
	droppedBody: Record<string, unknown>,
): Promise<AgentNameAdmission> {
	const authUser = c.get("authUser") as AuthUser;
	const isKey = authUser.source === "api_key" && authUser.keyId !== null;
	if (!isKey) {
		const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanRenameSession);
		return refusal ? { refusal } : { refusal: null, bindKeyId: null };
	}

	if ((await getRequestMode(c)) === "solo") return { refusal: null, bindKeyId: null };
	const [row] = await getDb()
		.select({
			sessionId: sessions.sessionId,
			ownerUserId: sessions.ownerUserId,
			ingestKeyId: sessions.ingestKeyId,
		})
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	if (!row) return { refusal: null, bindKeyId: null };
	const posting = { ownerUserId: authUser.userId, ingestKeyId: authUser.keyId };
	const verdict = await judgeForeignKeyWrite(row, posting);
	if (!verdict.drop) return { refusal: null, bindKeyId: verdict.bindKeyId };
	incrementIngestForeignKeyDropped();
	return { refusal: c.json(droppedBody) };
}

/**
 * A signed-in caller's rate-limit bucket is keyed by session id, which the
 * caller chooses, so an id that doesn't exist answers 404 here, before the
 * limiter creates a bucket for it. An API key's bucket is keyed by the key, not
 * the session, so a key skips the lookup.
 */
async function requireKnownSessionForDashboardCaller(c: Context, next: Next) {
	const authUser = c.get("authUser") as AuthUser | undefined;
	if (authUser?.source === "api_key") return next();
	const [row] = await getDb()
		.select({ sessionId: sessions.sessionId })
		.from(sessions)
		.where(eq(sessions.sessionId, c.req.param("sessionId") ?? ""))
		.limit(1);
	if (!row) return c.json({ error: "Session not found" }, 404);
	return next();
}

/**
 * `?owner=` for the list and the stats poll: the scope to filter on, or the
 * 400 to send. `me` is the signed-in user, or the owner of the key in use; a
 * caller with neither (an ownerless key, auth disabled) gets a refusal instead
 * of silently seeing everyone.
 */
function ownerScopeFromQuery(
	c: Context,
): { scope: OwnerScope | undefined; echo: OwnerScopeEcho } | { refusal: Response } {
	const raw = c.req.query("owner");
	const parsed = parseOwnerParam(raw);
	if (!parsed) return { refusal: c.json({ error: "invalid_owner", value: echoed(raw) }, 400) };
	const authUser = c.get("authUser") as AuthUser | undefined;
	const scope = resolveOwnerScope(parsed, authUser?.userId);
	if (scope === null) return { refusal: c.json({ error: "owner_me_unavailable" }, 400) };
	return { scope, echo: ownerScopeEcho(parsed, scope) };
}

/**
 * `?host=` for the list and the stats poll: the machine to filter on (an exact
 * name, or the reserved token for sessions with none), or the 400 to send. The
 * refusal echoes at most a short prefix of what was sent.
 */
function hostScopeFromQuery(
	c: Context,
): { scope: HostScope | undefined; echo: HostFilterEcho } | { refusal: Response } {
	const raw = c.req.query("host");
	const parsed = parseHostParam(raw);
	if (!parsed) return { refusal: c.json({ error: "invalid_host", value: echoed(raw) }, 400) };
	return { scope: resolveHostScope(parsed), echo: hostFilterEcho(parsed) };
}

/**
 * Which key reported the session (its name and whether it is a service key,
 * never its id), for the callers who may know: on a solo instance everyone who
 * is in, in a team an admin, the session's owner and the key's owner (a key's
 * label can name a person's machine). Anyone else gets the field omitted, so it
 * doesn't even say whether a key reported the session.
 */
async function reportedByKeyFor(
	c: Context,
	detail: SessionDetailRead,
): Promise<{ name: string; serviceKey: boolean } | null | undefined> {
	const { reportingKey, mode } = detail;
	// The lists are read only to say whether an ownerless key is a service key.
	const lists =
		reportingKey && reportingKey.ownerUserId === null ? await readServiceKeyLists() : null;
	const actor = await getRequestActor(c, {
		mode,
		keptAdminServiceKeyIds: lists?.admin,
	});
	const mayKnow =
		actor.mode === "solo" ||
		actor.role === "admin" ||
		(actor.userId !== null &&
			(actor.userId === (detail.session.ownerUserId ?? null) ||
				actor.userId === reportingKey?.ownerUserId));
	if (!mayKnow) return undefined;
	if (!reportingKey) return null;
	return {
		name: reportingKey.name,
		serviceKey: lists ? isServiceKeyRow(reportingKey, lists) : false,
	};
}

/**
 * True when the request named a user id (not `me`) that is no user: its list and
 * counts are empty by definition, so the route answers without a scan. One
 * primary-key read, and the answer is the same shape a user with no sessions
 * gets, so it says nothing about which ids exist.
 */
async function namesNoSuchUser(echo: OwnerScopeEcho): Promise<boolean> {
	if (echo.kind !== "user" || !echo.userId) return false;
	const [row] = await getDb()
		.select({ id: users.id })
		.from(users)
		.where(eq(users.id, echo.userId))
		.limit(1);
	return !row;
}

/**
 * Runs a handler that scans: when the scan queue is full the answer is a 503
 * `busy` with a one second Retry-After rather than a request that waits behind
 * hundreds of others.
 */
async function orBusy(c: Context, handle: () => Promise<Response>): Promise<Response> {
	try {
		return await handle();
	} catch (err) {
		if (!(err instanceof OwnTurnBusyError)) throw err;
		c.header("Retry-After", "1");
		return c.json({ error: "busy" }, 503);
	}
}

/**
 * Adds `usage` to list and card rows the viewer may read (AGEN-164). The one place a row gets it: never the
 * shared DTO builder, the notifier or a WebSocket frame. A lookup failure leaves the rows as they were,
 * since usage is an extra and the list is not.
 */
async function attachUsage<T extends { sessionId: string; ownerUserId?: string | null }>(
	c: Context,
	rows: T[],
): Promise<T[]> {
	if (rows.length === 0) return rows;
	try {
		const actor = await getRequestActor(c);
		const found = await usageSummariesFor(
			actor,
			rows.map((r) => ({ sessionId: r.sessionId, ownerUserId: r.ownerUserId ?? null })),
		);
		if (found.size === 0) return rows;
		return rows.map((r) => {
			const usage = found.get(r.sessionId);
			return usage ? { ...r, usage } : r;
		});
	} catch (err) {
		console.error(
			JSON.stringify({
				kind: "usage_attach_failed",
				level: "error",
				error: err instanceof Error ? err.name : "unknown",
			}),
		);
		return rows;
	}
}

/** The detail's session with its full usage summary, when it has usage and the viewer may read it. */
async function withDetailUsage<T extends { ownerUserId?: string | null }>(
	c: Context,
	sessionId: string,
	session: T,
): Promise<T> {
	try {
		// The usage rows are read first: most sessions have none, and then who may read them (a mode and role
		// lookup an observe key would otherwise pay on every detail read) never matters.
		const detail = await usageDetailFor(sessionId);
		if (!detail) return session;
		if (!canReadUsage(await getRequestActor(c), { ownerUserId: session.ownerUserId ?? null })) {
			return session;
		}
		return { ...session, usage: detail.summary };
	} catch {
		return session;
	}
}

/**
 * `watcherOpen` for the detail read, only for a caller who may read the session (S12): an
 * unreadable session says nothing about its requests. One indexed read.
 */
async function watcherOpenFields(
	c: Context,
	sessionId: string,
	ownerUserId: string | null,
): Promise<{ watcherOpen?: boolean }> {
	if (!canReadSession(await getRequestActor(c), { ownerUserId })) return {};
	return { watcherOpen: (await openWatcherSessionIds([sessionId])).has(sessionId) };
}

/**
 * Tell every open dashboard the session changed, in the shape every other
 * session update takes (owner fields included, the recorded key never). A
 * session that no longer exists broadcasts nothing.
 */
async function broadcastSession(sessionId: string): Promise<void> {
	const session = await getSession(sessionId);
	if (session) notifySessionUpdated(session);
}

/**
 * The request body as a plain JSON object, or null when it is not valid JSON or
 * is not an object (an array, a bare value). Callers answer null with 400
 * invalid_body rather than letting a bad body reach the database.
 */
async function readJsonObject(c: Context): Promise<Record<string, unknown> | null> {
	const body: unknown = await c.req.json().catch(() => null);
	if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
	return body as Record<string, unknown>;
}

function invalidBody(c: Context): Response {
	return c.json({ error: "invalid_body" }, 400);
}

/** The events as the request asked for them: whole, or in their compact form. */
function shapeEvents<T extends object>(rows: T[], compact: boolean) {
	return compact ? rows.map((row) => compactEvent(row)) : rows;
}

// GET /api/v1/sessions - List sessions
sessionsRouter.get("/sessions", async (c) => {
	const status = c.req.query("status") as SessionStatus | undefined;
	let agentType: ReturnType<typeof parseAgentTypeQuery>;
	try {
		agentType = parseAgentTypeQuery(c.req.query("agent_type"));
	} catch (err) {
		if (err instanceof InvalidAgentTypeQueryError) {
			return c.json(
				{ error: "invalid_agent_type", value: echoed(err.value), allowed: AGENT_TYPES },
				400,
			);
		}
		throw err;
	}
	const projectId = c.req.query("projectId") as string | undefined;
	const limit = parseBoundedInt(c.req.query("limit"), DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
	if (limit === null) {
		return c.json(
			{ error: "invalid_limit", value: echoed(c.req.query("limit")), max: MAX_LIST_LIMIT },
			400,
		);
	}
	const offset = parseBoundedInt(c.req.query("offset"), 0, 0, MAX_LIST_OFFSET);
	if (offset === null) {
		return c.json(
			{ error: "invalid_offset", value: echoed(c.req.query("offset")), max: MAX_LIST_OFFSET },
			400,
		);
	}

	// AGEN: filter by the computed operational state (waiting/working/idle/
	// error) rather than the raw lifecycle status. Validated the same way
	// agent_type is — an unrecognized value 400s instead of silently
	// matching zero rows.
	const operationalParam = c.req.query("operational");
	let operational: ActiveOperationalStatus | undefined;
	if (operationalParam) {
		if (!(ACTIVE_OPERATIONAL_STATUSES as readonly string[]).includes(operationalParam)) {
			return c.json(
				{
					error: "invalid_operational",
					value: echoed(operationalParam),
					allowed: ACTIVE_OPERATIONAL_STATUSES,
				},
				400,
			);
		}
		operational = operationalParam as ActiveOperationalStatus;
	}

	// S12: the Blocked set (an open permission wait or an open watcher request). Only `blocked` is
	// defined; it is its own question, so it is not combined with a status, an operational filter or a
	// projection.
	const attentionParam = c.req.query("attention");
	let attention: "blocked" | undefined;
	if (attentionParam !== undefined) {
		if (attentionParam !== "blocked") {
			return c.json(
				{ error: "invalid_attention", value: echoed(attentionParam), allowed: ["blocked"] },
				400,
			);
		}
		attention = "blocked";
		const conflicting =
			status !== undefined
				? "status"
				: operational
					? "operational"
					: c.req.query("fields") !== undefined
						? "fields"
						: undefined;
		if (conflicting) {
			return c.json({ error: "unsupported_combination", params: ["attention", conflicting] }, 400);
		}
	}

	// The dashboard's tabs: exactly what the matching stats count describes. They
	// are their own question, so combining one with a status or an operational
	// filter is refused rather than half-honoured.
	// `recent` is the Completed tab narrowed to a window of last activity
	// (`window`, default 24h): a view of Completed, not a fourth tab of the partition.
	const tabParam = c.req.query("tab");
	const windowParam = c.req.query("window");
	let tab: SessionListTab | undefined;
	let recentWindow: RecentWindow | undefined;
	if (tabParam !== undefined) {
		if (tabParam === "recent") {
			tab = "completed";
			recentWindow = DEFAULT_RECENT_WINDOW;
			if (windowParam !== undefined) {
				if (!isRecentWindow(windowParam)) {
					return c.json(
						{ error: "invalid_window", value: echoed(windowParam), allowed: RECENT_WINDOWS },
						400,
					);
				}
				recentWindow = windowParam;
			}
		} else if (!(SESSION_LIST_TABS as readonly string[]).includes(tabParam)) {
			return c.json(
				{
					error: "invalid_tab",
					value: echoed(tabParam),
					allowed: [...SESSION_LIST_TABS, "recent"],
				},
				400,
			);
		} else {
			tab = tabParam as SessionListTab;
		}
		const conflicting = status !== undefined ? "status" : operational ? "operational" : undefined;
		if (conflicting) {
			return c.json({ error: "unsupported_combination", params: ["tab", conflicting] }, 400);
		}
	}
	if (windowParam !== undefined && recentWindow === undefined) {
		return c.json({ error: "unsupported_combination", params: ["window", "tab"] }, 400);
	}

	// AGEN: server-side search (displayName/cwd/gitBranch), composes with
	// operational= and status= — see searchCondition in session-tracker.ts.
	// Capped the same way the other query params are validated: an
	// unbounded `q` is forwarded straight into a LIKE/ILIKE pattern.
	const q = c.req.query("q");
	if (q !== undefined && q.length > SESSIONS_QUERY_MAX_LENGTH) {
		return c.json({ error: "query_too_long", value: q.length }, 400);
	}

	// AGEN: mirrors the dashboard's "Show scratch workspaces" toggle
	// server-side — see excludeScratch in session-tracker.ts.
	const excludeScratch = c.req.query("excludeScratch") === "true";

	// AGEN: whose sessions — one scope for the rows, the total and (via the
	// stats route) the counts. See ownerScopeFromQuery.
	const ownerResult = ownerScopeFromQuery(c);
	if ("refusal" in ownerResult) return ownerResult.refusal;
	const owner = ownerResult.scope;
	const ownerScope = ownerResult.echo;
	const hostResult = hostScopeFromQuery(c);
	if ("refusal" in hostResult) return hostResult.refusal;
	const host = hostResult.scope;
	const hostFilter = hostResult.echo;

	// `view=card`: the rows a phone's list draws (see session-card.ts). The default
	// view is the full row, unchanged.
	const viewParam = c.req.query("view");
	if (viewParam !== undefined && viewParam !== "full" && viewParam !== "card") {
		return c.json(
			{ error: "invalid_view", value: echoed(viewParam), allowed: ["full", "card"] },
			400,
		);
	}
	const card = viewParam === "card";

	// F128: opt-in narrow projection (the relay's per-tick Codex paging). An
	// unknown or empty field list is a 400, so a typo can't silently fall back
	// to the heavy full rows. Without `fields` the response is unchanged.
	const fieldsParam = c.req.query("fields");
	if (fieldsParam !== undefined && card) {
		return c.json({ error: "unsupported_combination", params: ["fields", "view"] }, 400);
	}
	if (fieldsParam !== undefined && operational !== undefined) {
		// The projection pages by recency and has no classifier; honouring one and
		// silently dropping the other would answer a question nobody asked.
		return c.json({ error: "unsupported_combination", params: ["fields", "operational"] }, 400);
	}
	if (fieldsParam !== undefined) {
		const fields = fieldsParam.split(",").map((f) => f.trim());
		const invalid = fields.find((f) => !isSessionListField(f));
		if (invalid !== undefined)
			return c.json({ error: "invalid_field", value: echoed(invalid) }, 400);
		if (await namesNoSuchUser(ownerScope)) {
			return c.json({ sessions: [], ownerScope, hostFilter });
		}
		const rows = await getSessionSummaries(
			{
				status,
				tab,
				recentWindow,
				agentType,
				projectId,
				q,
				excludeScratch,
				owner,
				host,
				limit,
				offset,
			},
			fields as SessionListField[],
		);
		return c.json({ sessions: rows, ownerScope, hostFilter });
	}

	if (await namesNoSuchUser(ownerScope)) {
		return c.json({ sessions: [], total: 0, ownerScope, hostFilter });
	}

	return orBusy(c, async () => {
		const result = await (card ? getSessionCards : getSessions)({
			status,
			tab,
			recentWindow,
			agentType,
			projectId,
			operational,
			attention,
			viewer: await getRequestActor(c),
			q,
			excludeScratch,
			owner,
			host,
			limit,
			offset,
		});
		return c.json({
			...result,
			sessions: await attachUsage(
				c,
				result.sessions as Array<{ sessionId: string; ownerUserId?: string | null }>,
			),
			ownerScope,
			hostFilter,
		});
	});
});

// GET /api/v1/sessions/stats - Dashboard stats
sessionsRouter.get("/sessions/stats", async (c) => {
	const excludeScratch = c.req.query("excludeScratch") === "true";
	const ownerResult = ownerScopeFromQuery(c);
	if ("refusal" in ownerResult) return ownerResult.refusal;
	const owner = ownerResult.scope;
	const ownerScope = ownerResult.echo;
	const hostResult = hostScopeFromQuery(c);
	if ("refusal" in hostResult) return hostResult.refusal;
	const host = hostResult.scope;
	const hostFilter = hostResult.echo;

	// AGEN: `group_by=owner` answers the whole team in one grouped pass, and
	// `group_by=host` the same for every machine. The response shape differs from
	// the plain poll, so it is opt-in.
	const groupBy = c.req.query("group_by");
	if (groupBy !== undefined && groupBy !== "owner" && groupBy !== "host") {
		return c.json({ error: "invalid_group_by", value: echoed(groupBy) }, 400);
	}
	if (await namesNoSuchUser(ownerScope)) {
		const empty =
			groupBy === "owner"
				? emptyStatsByOwner()
				: groupBy === "host"
					? emptyStatsByHost()
					: emptyStats();
		return c.json({ ownerScope, hostFilter, ...empty });
	}
	const options = { excludeScratch, owner, host };
	return orBusy(c, async () => {
		if (groupBy === "owner") {
			return c.json({ ownerScope, hostFilter, ...(await getStatsByOwner(options)) });
		}
		if (groupBy === "host") {
			return c.json({ ownerScope, hostFilter, ...(await getStatsByHost(options)) });
		}
		return c.json({
			ownerScope,
			hostFilter,
			...(await getStats({ ...options, viewer: await getRequestActor(c) })),
		});
	});
});

// GET /api/v1/sessions/usage - Lifetime usage of the sessions with usage updated in the window (AGEN-164).
// Registered before `/sessions/:sessionId`, or "usage" would be read as a session id.
const MAX_USAGE_DAYS = 90;
sessionsRouter.get("/sessions/usage", async (c) => {
	const ownerResult = ownerScopeFromQuery(c);
	if ("refusal" in ownerResult) return ownerResult.refusal;
	const hostResult = hostScopeFromQuery(c);
	if ("refusal" in hostResult) return hostResult.refusal;
	const groupBy = c.req.query("group_by");
	if (groupBy !== undefined && groupBy !== "model") {
		return c.json({ error: "invalid_group_by", value: echoed(groupBy) }, 400);
	}
	const days = parseBoundedInt(
		c.req.query("days"),
		USAGE_AGGREGATE_DEFAULT_DAYS,
		1,
		MAX_USAGE_DAYS,
	);
	if (days === null) {
		return c.json(
			{ error: "invalid_days", value: echoed(c.req.query("days")), max: MAX_USAGE_DAYS },
			400,
		);
	}
	const ownerScope = ownerResult.echo;
	const hostFilter = hostResult.echo;
	if (await namesNoSuchUser(ownerScope)) {
		return c.json({
			ownerScope,
			hostFilter,
			since: new Date(Date.now() - days * 86_400_000).toISOString(),
			totals: {
				sessions: 0,
				totalTokens: 0,
				estCostUsd: null,
				costLowerBound: false,
				unpricedTokens: 0,
			},
			byModel: [],
			topSessions: [],
		});
	}
	return orBusy(c, async () => {
		const body = await getUsageAggregate({
			actor: await getRequestActor(c),
			owner: ownerResult.scope,
			host: hostResult.scope,
			days,
			ownerEcho: JSON.stringify(ownerScope),
			hostEcho: JSON.stringify(hostFilter),
		});
		return c.json({ ownerScope, hostFilter, ...body });
	});
});

// GET /api/v1/sessions/:sessionId/usage - The stored rows and summary of one session.
sessionsRouter.get("/sessions/:sessionId/usage", async (c: Context) => {
	const sessionId = c.req.param("sessionId");
	const [row] = await getDb()
		.select({ ownerUserId: sessions.ownerUserId })
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	// Missing and unreadable are one answer, so this is no oracle for which sessions exist.
	if (!row || !canReadUsage(await getRequestActor(c), row)) {
		return c.json({ error: "Session not found" }, 404);
	}
	const detail = await usageDetailFor(sessionId);
	c.header("Cache-Control", "no-store");
	return c.json(detail ?? { v: 1, rows: [], summary: null });
});

// DELETE /api/v1/sessions/:sessionId/usage - An admin clears a session's usage rows and receipts.
sessionsRouter.delete("/sessions/:sessionId/usage", async (c: Context) => {
	const sessionId = c.req.param("sessionId");
	const [row] = await getDb()
		.select({ sessionId: sessions.sessionId })
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	if (!row) return c.json({ error: "Session not found" }, 404);
	await resetUsage(sessionId);
	logAdminAction("session_usage_reset", await getRequestActor(c), { sessionId });
	return c.json({ ok: true });
});

// GET /api/v1/sessions/:sessionId - Session detail
/** The one projection the detail serves: the status line's name lookup. */
const SESSION_DETAIL_FIELDS = ["displayName"] as const;

sessionsRouter.get("/sessions/:sessionId", async (c: Context) => {
	const sessionId = c.req.param("sessionId");

	// `?fields=displayName`: the sessions row's name and nothing else (no events,
	// no timeline), so a caller that asks on every render gets a small, fast
	// answer however long the session is. The shape is a subset of the detail's
	// (`{ session: { sessionId, displayName } }`), so a client asking a server that
	// predates this (which ignores the parameter) still finds the name.
	const rawFields = c.req.queries("fields");
	if (rawFields !== undefined) {
		// Every value counts: a repeated parameter can't carry a second field past the check.
		const invalid = rawFields
			.flatMap((value) => value.split(","))
			.map((field) => field.trim())
			.find((field) => !(SESSION_DETAIL_FIELDS as readonly string[]).includes(field));
		if (invalid !== undefined) {
			return c.json({ error: "invalid_field", value: echoed(invalid) }, 400);
		}
		const named = await getSessionName(sessionId);
		if (!named) return c.json({ error: "Session not found" }, 404);
		return c.json({ session: named });
	}

	// Opt-in shaping for a phone: fewer events, compact events, parts left out. Without
	// the parameters the response is exactly what it always was. A compact read that
	// doesn't say how many events it wants gets the newest few: that read exists to be
	// small, and the timeline pages back from there.
	const compact = parseFlagParam(c.req.query("compact"));
	if (compact === null) {
		return c.json({ error: "invalid_compact", value: echoed(c.req.query("compact")) }, 400);
	}
	const eventsLimit = parseBoundedInt(
		c.req.query("eventsLimit"),
		compact ? DEFAULT_COMPACT_DETAIL_EVENTS : DEFAULT_DETAIL_EVENTS,
		0,
		DEFAULT_DETAIL_EVENTS,
	);
	if (eventsLimit === null) {
		return c.json(
			{
				error: "invalid_events_limit",
				value: echoed(c.req.query("eventsLimit")),
				max: DEFAULT_DETAIL_EVENTS,
			},
			400,
		);
	}
	const omitted = parseDetailOmit(c.req.queries("omit"));
	if ("invalid" in omitted) {
		return c.json(
			{ error: "invalid_omit", value: echoed(omitted.invalid), allowed: DETAIL_OMITTABLE },
			400,
		);
	}
	const { omit } = omitted;

	const detail = await getSessionDetail(sessionId);

	if (!detail) {
		return c.json({ error: "Session not found" }, 404);
	}
	// Omitted text parts stay as keys holding null, so a client that reads them as
	// nullable needs no second code path.
	const session = {
		...detail.session,
		...(await watcherOpenFields(c, sessionId, detail.session.ownerUserId ?? null)),
		...(omit.has("claudeMd")
			? {
					claudeMdContent: null,
					claudeMdPath: null,
					claudeMdChecksum: null,
					claudeMdUpdatedAt: null,
				}
			: {}),
		...(omit.has("notes") ? { notes: null } : {}),
	};

	// Get timeline events for the detail page; the UI handles mode filtering.
	const eventRows =
		omit.has("events") || eventsLimit === 0
			? []
			: await getDb()
					.select()
					.from(events)
					.where(eq(events.sessionId, sessionId))
					.orderBy(desc(events.id))
					.limit(eventsLimit);
	const sessionEvents = shapeEvents(toSessionEventDtos(eventRows), compact);

	// C1: controlActions metadata carries the injected prompt and launch.env
	// (control-actions.ts:187-194). An observe-scoped caller may read session
	// detail (it's in OBSERVE_READ_PATHS) but must not see this embed.
	const authUser = c.get("authUser") as AuthUser | undefined;
	const operator = callerHasManageScope(authUser);
	// Past the scope, the embed is the session's owner's (or an admin's; solo is everyone's): another member
	// gets none. Either way the launch environment is never in it.
	const controlActions =
		operator && !omit.has("controlActions") && (await mayChangeSession(c, sessionId))
			? await listControlActionsForSession(sessionId, { includePrompt: true })
			: undefined;
	const reportedByKey =
		operator && !omit.has("reportedByKey") ? await reportedByKeyFor(c, detail) : undefined;

	return c.json({
		session: await withDetailUsage(c, sessionId, session),
		events: sessionEvents,
		controlActions,
		reportedByKey,
	});
});

// GET /api/v1/sessions/:sessionId/file-changes - What each prompt changed, a page at a time
sessionsRouter.get("/sessions/:sessionId/file-changes", async (c) => {
	const raw = c.req.query("beforeId");
	const beforeId = raw === undefined ? undefined : parseBeforeId(raw);
	if (beforeId === null) return c.json({ error: "invalid_before_id", value: echoed(raw) }, 400);
	return orBusy(c, async () => {
		const index = await readFileChangeIndex(c.req.param("sessionId"), beforeId);
		return index ? c.json(index) : c.json({ error: "Session not found" }, 404);
	});
});

// GET /api/v1/sessions/:sessionId/file-changes/detail?ids=1,2 - The content of named edits
sessionsRouter.get("/sessions/:sessionId/file-changes/detail", async (c) => {
	const ids = parseEventIds(c.req.query("ids"));
	if (!ids) return c.json({ error: "invalid_ids", max: MAX_DETAIL_IDS }, 400);
	return orBusy(c, async () => {
		const detail = await readFileChangeDetail(c.req.param("sessionId"), ids);
		return detail ? c.json(detail) : c.json({ error: "Session not found" }, 404);
	});
});

// GET /api/v1/sessions/:sessionId/timeline - Paginated event timeline
sessionsRouter.get("/sessions/:sessionId/timeline", async (c) => {
	const sessionId = c.req.param("sessionId");
	const limit = parseBoundedInt(c.req.query("limit"), DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
	if (limit === null) {
		return c.json(
			{ error: "invalid_limit", value: echoed(c.req.query("limit")), max: MAX_LIST_LIMIT },
			400,
		);
	}
	const offset = parseBoundedInt(c.req.query("offset"), 0, 0, MAX_LIST_OFFSET);
	if (offset === null) {
		return c.json(
			{ error: "invalid_offset", value: echoed(c.req.query("offset")), max: MAX_LIST_OFFSET },
			400,
		);
	}

	// `beforeId` pages by keyset: the events older than that id, newest first. A
	// page ends at its last event's id, so an event written meanwhile can't shift
	// the next page the way an offset would. The two are different questions, so
	// combining them is refused rather than half-honoured.
	const beforeIdParam = c.req.query("beforeId");
	let beforeId: number | undefined;
	if (beforeIdParam !== undefined) {
		const parsed = parseBeforeId(beforeIdParam);
		if (parsed === null) {
			return c.json({ error: "invalid_before_id", value: echoed(beforeIdParam) }, 400);
		}
		if (c.req.query("offset") !== undefined) {
			return c.json({ error: "unsupported_combination", params: ["beforeId", "offset"] }, 400);
		}
		beforeId = parsed;
	}
	const compact = parseFlagParam(c.req.query("compact"));
	if (compact === null) {
		return c.json({ error: "invalid_compact", value: echoed(c.req.query("compact")) }, 400);
	}

	const sessionEvents = toSessionEventDtos(
		await getDb()
			.select()
			.from(events)
			.where(
				beforeId === undefined
					? eq(events.sessionId, sessionId)
					: and(eq(events.sessionId, sessionId), lt(events.id, beforeId)),
			)
			.orderBy(desc(events.id))
			.limit(limit)
			.offset(offset),
	);

	// A phone's read (`beforeId`, or `compact` without an `offset`) is told where the next
	// older page starts: the oldest id of this page when the page is full, else null (the
	// log has ended). Plain and offset reads keep their `{ events }` shape.
	const keysetRead = c.req.query("offset") === undefined && (beforeId !== undefined || compact);
	if (!keysetRead) return c.json({ events: shapeEvents(sessionEvents, compact) });
	const nextBeforeId =
		sessionEvents.length === limit ? (sessionEvents[sessionEvents.length - 1]?.id ?? null) : null;
	return c.json({ events: shapeEvents(sessionEvents, compact), nextBeforeId });
});

// PUT /api/v1/sessions/:sessionId/notes - Save notes for a session
sessionsRouter.put("/sessions/:sessionId/notes", async (c) => {
	const sessionId = c.req.param("sessionId");
	const body = await readJsonObject(c);
	// null clears the notes; a missing or non-string value is a malformed call.
	if (!body || !(typeof body.notes === "string" || body.notes === null)) return invalidBody(c);
	const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanEditSessionNotes);
	if (refusal) return refusal;

	await getDb()
		.update(sessions)
		.set({ notes: body.notes ?? "" })
		.where(eq(sessions.sessionId, sessionId));
	await broadcastSession(sessionId);

	return c.json({ ok: true });
});

// PUT /api/v1/sessions/:sessionId/rename - Rename a session
//
// Slice DELETE-RENAME-1: business logic lives in `renameSession`, which
// wraps the `sessions` + (optional) `managed_sessions` updates in a
// transaction. The route handler only validates input.
//
// `source` (F5 / Decision 6, optional; contract revised per codex r2
// Medium #1) records who initiated the rename. Only an explicit
// `source: "user"` stamps `metadata.renameSource = "user"`, which
// `applyNativeName` below checks to refuse a later native-name pull. An
// omitted `source` is legacy-neutral: the rename happens and the flag is
// left untouched, so a mixed-version old relay sending `{ name }` can't be
// misclassified as a manual rename. `source: "sync"` (pre-Phase-3 relays'
// Codex name sync) is not a plain rename: it takes the native-name path,
// so a manual pin wins and only `metadata.nativeName` is recorded (F121,
// below). The dashboard (src/web/lib/api.ts) and the Ask "rename X to Y"
// command both send `source: "user"` explicitly.
//
// D14: `source: "reset"` is a distinct branch — it clears the manual-rename
// pin (and applies any already-observed native name immediately) instead of
// setting a new display name, so `name` is optional ONLY in this branch
// (F47: the carve-out must not leak into the plain-rename 400-on-missing-name
// check). Stays manage-only; it is deliberately NOT in
// INGEST_WRITABLE_ROUTES.
// xander (Low, optional): the only three values anything ever sends are
// "user" (dashboard/Ask), "sync" (relay Codex name-sync) and "reset" (D14) —
// reject anything else outright instead of silently legacy-neutral no-op'ing
// on a typo'd or unexpected value.
const ALLOWED_RENAME_SOURCES = new Set(["user", "sync", "reset"]);

sessionsRouter.put("/sessions/:sessionId/rename", async (c) => {
	const sessionId = c.req.param("sessionId");
	const body = await readJsonObject(c);
	if (!body || !(body.name === undefined || typeof body.name === "string")) return invalidBody(c);
	if (body.source !== undefined && typeof body.source !== "string") return invalidBody(c);
	const { name, source } = body as { name?: string; source?: string };

	if (source !== undefined && !ALLOWED_RENAME_SOURCES.has(source)) {
		return c.json({ error: "invalid_source", value: echoed(source) }, 400);
	}

	if (source === "reset") {
		const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanRenameSession);
		if (refusal) return refusal;
		const result = await resetNameSource(sessionId);
		if (!result.found) return c.json({ error: "Session not found" }, 404);
		const session = await getSession(sessionId);
		if (session) notifySessionUpdated(session);
		return c.json({ ok: true });
	}

	if (!name?.trim()) return c.json({ error: "Name required" }, 400);

	// ian F121: pre-Phase-3 relays push Codex thread titles here with
	// source:"sync" (and a manage key). That's an agent-reported name, so it
	// takes the native-name path: a manual pin wins, nativeName is recorded,
	// and the response stays 200 (an unknown session is still a silent no-op).
	if (source === "sync") {
		const admission = await admitAgentName(c, sessionId, { ok: true });
		if (admission.refusal) return admission.refusal;
		const result = await applyNativeName(sessionId, name);
		if (result.applied) {
			if (admission.bindKeyId) await bindIngestKey(sessionId, admission.bindKeyId);
			const session = await getSession(sessionId);
			if (session) notifySessionUpdated(session);
		}
		return c.json({ ok: true });
	}

	const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanRenameSession);
	if (refusal) return refusal;
	await renameSession(sessionId, name, { source });
	const session = await getSession(sessionId);
	if (session) notifySessionUpdated(session);
	return c.json({ ok: true });
});

// PUT /api/v1/sessions/:sessionId/native-name - Pull-only sync (F5) of
// Claude Code's native session_name into displayName. Called by
// scripts/statusline.sh through the local relay on every render where the
// native name changed. Deliberately 404s on an unknown session — a
// departure from /rename's silent no-op-on-missing-row behavior — so the
// statusline caller can distinguish "not yet ingested, retry next render"
// from a successful call. See Decision 6 and applyNativeName for the
// manual-rename precedence rule.
//
// D1/D20: this is the one INGEST_WRITABLE_ROUTES entry — an ingest-scoped
// relay/statusline key may call it directly. hookRateLimit here opts into a
// real 429 (unlike /hooks' always-200 contract) since this is a dashboard-
// adjacent write path, not the ingest firehose.
// xander F92: a native name is at most 200 code points after sanitizing; 16
// KiB is generous and keeps an ingest key from making the server buffer and
// parse arbitrarily large bodies.
const NATIVE_NAME_BODY_LIMIT_BYTES = 16 * 1024;

sessionsRouter.put(
	"/sessions/:sessionId/native-name",
	bodyLimit({
		maxSize: NATIVE_NAME_BODY_LIMIT_BYTES,
		onError: (c) => c.json({ error: "payload_too_large" }, 413),
	}),
	requireKnownSessionForDashboardCaller,
	hookRateLimit({ bucketPrefix: "native-name:", onLimit: "429" }),
	async (c) => {
		const sessionId = c.req.param("sessionId");
		const { name } = await c.req.json<{ name: string }>();

		if (!name?.trim()) return c.json({ error: "Name required" }, 400);

		const admission = await admitAgentName(c, sessionId, { ok: true, applied: false });
		if (admission.refusal) return admission.refusal;
		const result = await applyNativeName(sessionId, name);
		if (result.reason === "empty_after_sanitize") {
			return c.json({ error: "Name required" }, 400);
		}
		if (!result.found) return c.json({ error: "Session not found" }, 404);

		if (result.applied) {
			if (admission.bindKeyId) await bindIngestKey(sessionId, admission.bindKeyId);
			const session = await getSession(sessionId);
			if (session) notifySessionUpdated(session);
		}

		return c.json({ ok: true, applied: result.applied });
	},
);

// A control action carries the prompt that was sent and the launch's environment, so in team mode it is
// the session owner's (or an admin's) to read.
sessionsRouter.get("/sessions/:sessionId/control-actions", async (c) => {
	const refusal = await refuseUnlessMayChange(c, c.req.param("sessionId") ?? "");
	if (refusal) return refusal;
	const actions = await listControlActionsForSession(c.req.param("sessionId"), {
		includePrompt: true,
	});
	return c.json({ controlActions: actions });
});

/** A control request refused because the session's host can't take it: 409 with a code a client can branch on. */
function hostRefusalResponse(c: Context, error: unknown) {
	if (
		error instanceof HostOfflineError ||
		error instanceof HostGoneError ||
		error instanceof HostUpgradeRequiredError ||
		error instanceof ManagedStateNotContinuableError ||
		error instanceof NothingToStopError ||
		error instanceof StopNotSupportedError
	) {
		return c.json({ error: error.code, message: error.message }, 409);
	}
	return null;
}

sessionsRouter.post("/sessions/:sessionId/stop", async (c: Context) => {
	const unsafe = refuseUnsafeBodylessMutation(c);
	if (unsafe) return unsafe;
	const refusal = await refuseUnlessMayChange(c, c.req.param("sessionId") ?? "");
	if (refusal) return refusal;
	try {
		const authUser = c.get("authUser") as AuthUser | undefined;
		const action = await queueStopAction(c.req.param("sessionId"), actorFromAuthUser(authUser));
		return c.json({ action: redactControlAction(action, { includePrompt: true }) }, 202);
	} catch (error) {
		const hostRefusal = hostRefusalResponse(c, error);
		if (hostRefusal) return hostRefusal;
		if (error instanceof ControlBusyError) {
			// A code, as the other stop refusals are; the old sentence stays in `message` for a client that prints it.
			return c.json({ error: "control_busy", message: error.message }, 400);
		}
		// An unexpected failure: the detail goes to the log, never into the response.
		console.error("[sessions] stop could not be queued:", error);
		return c.json({ error: "Unable to queue stop" }, 400);
	}
});

/**
 * Stop turn (AGEN-119): ends what a continued Claude session is doing and keeps it open. It runs nothing, so a
 * `manage` key may press it as it may Stop; owner or admin in team mode. A foreign Origin is refused, and so is
 * (with authentication off) a Host that is not loopback, an IP address or allowlisted. Six a minute per caller. The
 * app-level gate (AGEN-92) already refuses both; the checks here stay as a second line.
 */
sessionsRouter.post("/sessions/:sessionId/interrupt", async (c: Context) => {
	const foreign = refuseBadOrigin(c);
	if (foreign) return foreign;
	const host = c.req.header("Host");
	if (config.disableAuth && host !== undefined && !isTrustedHostWhenAuthOff(host)) {
		return c.json({ error: "bad_origin" }, 403);
	}
	const sessionId = c.req.param("sessionId") ?? "";
	const refusal = await refuseUnlessMayChange(c, sessionId);
	if (refusal) return refusal;
	const authUser = c.get("authUser") as AuthUser | undefined;
	const subject = authUser?.userId ?? authUser?.keyId ?? "anonymous";
	if (!tryConsumeSessionInterrupt(subject)) {
		c.header("Retry-After", String(sessionInterruptRetryAfterSeconds(subject)));
		return c.json({ error: "rate_limited" }, 429);
	}
	try {
		const action = await queueInterruptAction(sessionId, actorFromAuthUser(authUser), {
			keyId: authUser?.keyId ?? null,
		});
		return c.json({ action: redactControlAction(action, { includePrompt: false }) }, 202);
	} catch (error) {
		if (error instanceof SessionNotFoundError) return c.json({ error: "session_not_found" }, 404);
		if (error instanceof SessionNotManagedError) {
			return c.json({ error: "not_managed", message: error.message }, 409);
		}
		if (error instanceof LaunchMismatchError) {
			return c.json({ error: "launch_mismatch", message: error.message }, 409);
		}
		if (error instanceof InterruptNotSupportedError || error instanceof NoTurnRunningError) {
			return c.json({ error: error.code, message: error.message }, 409);
		}
		const hostRefusal = hostRefusalResponse(c, error);
		if (hostRefusal) return hostRefusal;
		console.error("[sessions] interrupt could not be queued:", error);
		return c.json({ error: "Unable to queue interrupt" }, 400);
	}
});

sessionsRouter.post("/sessions/:sessionId/prompt", async (c: Context) => {
	const unsafe = refuseUnsafeJsonMutation(c);
	if (unsafe) return unsafe;
	const refusal = await refuseUnlessMayChange(c, c.req.param("sessionId") ?? "");
	if (refusal) return refusal;
	try {
		const body = await c.req.json<{ prompt?: string }>();
		const authUser = c.get("authUser") as AuthUser | undefined;
		const action = await queuePromptAction(
			c.req.param("sessionId"),
			body.prompt || "",
			actorFromAuthUser(authUser),
		);
		return c.json({ action: redactControlAction(action, { includePrompt: true }) }, 202);
	} catch (error) {
		const hostRefusal = hostRefusalResponse(c, error);
		if (hostRefusal) return hostRefusal;
		// A code a client can branch on (a takeover fork takes no line that starts with a slash).
		if (error instanceof PromptUnsafeError) {
			return c.json({ error: error.code, reason: "slash_command", message: error.message }, 400);
		}
		if (error instanceof HumanRequiredError || error instanceof ForkOptionsHostNotYoursError) {
			return c.json({ error: error.code, message: error.message }, 403);
		}
		if (error instanceof ControlBusyError) {
			return c.json({ error: error.message, reason: "control_busy" }, 400);
		}
		return c.json(
			{ error: error instanceof Error ? error.message : "Unable to queue prompt" },
			400,
		);
	}
});

const BIND_BODY_LIMIT_BYTES = 16 * 1024;
const BIND_BODY_KEYS = new Set(["targetSupervisorId", "sameMachineConfirmed", "forkOptions"]);

/**
 * Takes an observed Codex session over: the machine it ran on will resume it, so prompts, Stop and approvals
 * work from the dashboard. A person's act (a signed-in human, never an API key: an agent holding a manage key
 * must not be able to start a process on a machine and capture another conversation), and a request a page
 * could be tricked into sending, so it passes the browser origin gate first. Order: origin gate, body size
 * and type, human, the caller's budget, authority over the session, the strict body, the service.
 */
sessionsRouter.post(
	"/sessions/:sessionId/bind",
	requireBrowserOriginGate,
	bodyLimit({
		maxSize: BIND_BODY_LIMIT_BYTES,
		onError: (c) => c.json({ error: "payload_too_large" }, 413),
	}),
	async (c: Context) => {
		if (!isJsonContentType(c.req.header("Content-Type"))) {
			return c.json({ error: "unsupported_media_type" }, 415);
		}
		const authUser = c.get("authUser") as AuthUser | undefined;
		if (authUser && !isHumanCaller(authUser)) return c.json({ error: "human_required" }, 403);
		const subject = authUser?.userId ?? authUser?.keyId ?? "anonymous";
		if (!tryConsumeSessionBind(subject)) return c.json({ error: "rate_limited" }, 429);
		const sessionId = c.req.param("sessionId") ?? "";
		const actor = await getRequestActor(c);
		try {
			await assertCanBindSession(actor, sessionId);
			const body: unknown = await c.req.json().catch(() => null);
			if (typeof body !== "object" || body === null || Array.isArray(body)) {
				return c.json({ error: "invalid_body" }, 400);
			}
			const {
				targetSupervisorId,
				sameMachineConfirmed,
				forkOptions: rawForkOptions,
				...rest
			} = body as Record<string, unknown>;
			const forkOptions = parseForkOptionsRequest(rawForkOptions);
			if (
				forkOptions === null ||
				Object.keys(rest).length > 0 ||
				Object.keys(body).some((key) => !BIND_BODY_KEYS.has(key)) ||
				typeof targetSupervisorId !== "string" ||
				targetSupervisorId === "" ||
				sameMachineConfirmed !== true
			) {
				return c.json({ error: "invalid_body" }, 400);
			}
			const result = await bindObservedSession(
				sessionId,
				{ targetSupervisorId, sameMachineConfirmed, forkOptions },
				actor,
			);
			c.header("Cache-Control", "no-store");
			return c.json(
				{
					action: redactControlAction(result.action, { includePrompt: false }),
					launchRequestId: result.launchRequestId,
				},
				202,
			);
		} catch (error) {
			if (error instanceof BindRefusal) return refusedBind(c, error);
			throw error;
		}
	},
);

sessionsRouter.post("/sessions/:sessionId/retry", async (c: Context) => {
	const unsafe = refuseUnsafeBodylessMutation(c);
	if (unsafe) return unsafe;
	// A retry clones the session's launch (its env, prompt and host), so it is the owner's or an admin's.
	const refusal = await refuseUnlessMayChange(c, c.req.param("sessionId") ?? "");
	if (refusal) return refusal;
	try {
		const authUser = c.get("authUser") as AuthUser | undefined;
		const result = await retryLaunchForSession(
			c.req.param("sessionId"),
			actorFromAuthUser(authUser),
		);
		// The answer names the new launch; the environment it was cloned with, and its claim token, stay on the server.
		const { env: _env, claimToken: _claim, ...launch } = result.launchRequest;
		const { env: _specEnv, ...spec } = (launch.launchSpec ?? {}) as unknown as Record<
			string,
			unknown
		>;
		return c.json({ ...result, launchRequest: { ...launch, launchSpec: spec } }, 201);
	} catch (error) {
		if (error instanceof BindRefusal) return refusedBind(c, error);
		const hostRefusal = hostRefusalResponse(c, error);
		if (hostRefusal) return hostRefusal;
		return c.json({ error: error instanceof Error ? error.message : "Unable to retry" }, 400);
	}
});

sessionsRouter.post("/sessions/:sessionId/fork", async (c) => {
	return c.json({ error: "Fork is not implemented yet for this provider." }, 501);
});

/**
 * Resumes a managed Codex session whose process is gone. Same gates as a takeover (a signed-in person, the
 * browser origin gate, the shared per-caller budget, the session's owner), and no body: the host, the
 * directory and the privileges are the launch's own.
 */
sessionsRouter.post(
	"/sessions/:sessionId/resume",
	requireBrowserOriginGate,
	bodyLimit({
		maxSize: BIND_BODY_LIMIT_BYTES,
		onError: (c) => c.json({ error: "payload_too_large" }, 413),
	}),
	async (c: Context) => {
		const authUser = c.get("authUser") as AuthUser | undefined;
		if (authUser && !isHumanCaller(authUser)) return c.json({ error: "human_required" }, 403);
		const subject = authUser?.userId ?? authUser?.keyId ?? "anonymous";
		if (!tryConsumeSessionBind(subject)) return c.json({ error: "rate_limited" }, 429);
		const sessionId = c.req.param("sessionId") ?? "";
		const actor = await getRequestActor(c);
		try {
			await assertCanBindSession(actor, sessionId);
			const text = await c.req.text().catch(() => null);
			if (text === null) return c.json({ error: "invalid_body" }, 400);
			if (text.trim() !== "") {
				if (!isJsonContentType(c.req.header("Content-Type"))) {
					return c.json({ error: "unsupported_media_type" }, 415);
				}
				const body: unknown = (() => {
					try {
						return JSON.parse(text);
					} catch {
						return null;
					}
				})();
				if (
					typeof body !== "object" ||
					body === null ||
					Array.isArray(body) ||
					Object.keys(body).length > 0
				) {
					return c.json({ error: "invalid_body" }, 400);
				}
			}
			const result = await queueSessionResume(sessionId, actor);
			c.header("Cache-Control", "no-store");
			return c.json(
				{
					action: redactControlAction(result.action, { includePrompt: false }),
					launchRequestId: result.launchRequestId,
				},
				202,
			);
		} catch (error) {
			if (error instanceof BindRefusal) return refusedBind(c, error);
			throw error;
		}
	},
);

// PUT /api/v1/sessions/:sessionId/pin - Toggle pin
sessionsRouter.put("/sessions/:sessionId/pin", async (c) => {
	const sessionId = c.req.param("sessionId");
	const body = await readJsonObject(c);
	if (!body || typeof body.pinned !== "boolean") return invalidBody(c);
	const { pinned } = body;
	const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanPinSession);
	if (refusal) return refusal;

	await getDb().update(sessions).set({ isPinned: pinned }).where(eq(sessions.sessionId, sessionId));
	await broadcastSession(sessionId);

	return c.json({ ok: true });
});

// PATCH /api/v1/sessions/:sessionId/owner - { ownerUserId | null }. An admin (or an
// admin-equivalent key) hands a session to a user or clears its owner. The
// audit line below is the only record; nothing is stored on the row.
sessionsRouter.patch("/sessions/:sessionId/owner", async (c: Context) => {
	const sessionId = c.req.param("sessionId") ?? "";
	const body = (await c.req.json().catch(() => null)) as { ownerUserId?: unknown } | null;
	const owner = body?.ownerUserId;
	if (body === null || !("ownerUserId" in body) || (owner !== null && typeof owner !== "string")) {
		return c.json({ error: "invalid_patch" }, 400);
	}
	try {
		const result = await changeSessionOwner(sessionId, owner);
		if (!result.found) return c.json({ error: "Session not found" }, 404);
		logAdminAction("session_owner_changed", await getRequestActor(c), {
			sessionId,
			from: result.from,
			to: result.to,
		});
		const session = await getSession(sessionId);
		if (session) notifySessionUpdated(session);
		return c.json({ ok: true, session });
	} catch (err) {
		if (err instanceof OwnerNotFoundError) return c.json({ error: "user_not_found" }, 404);
		if (err instanceof OwnerDisabledError) return c.json({ error: "user_disabled" }, 409);
		throw err;
	}
});

// POST /api/v1/sessions/:sessionId/acknowledge - Dashboard "mark as seen"
// (AGEN). Stamps lastUserAcknowledgedAt only; see acknowledgeSession for the
// ownership rule. Idempotent; 404 for an unknown session; a non-owner caller
// gets 200 { acknowledged: false, reason: "not_owner" }, never an error.
// Rate-limited the same way /native-name is: a dashboard-adjacent write
// path, not the ingest firehose, so a real 429 rather than /hooks'
// always-200 contract.
sessionsRouter.post(
	"/sessions/:sessionId/acknowledge",
	requireKnownSessionForDashboardCaller,
	hookRateLimit({ bucketPrefix: "acknowledge:", onLimit: "429" }),
	async (c: Context) => {
		const sessionId = c.req.param("sessionId");
		// Optional body: { source } labels the timeline row (e.g.
		// "dismiss-error" for the explicit Dismiss-error action vs the
		// default "dashboard" for Mark-as-seen). Unparseable/absent body is
		// fine — this route has never required one.
		const body = await c.req.json<{ source?: string }>().catch(() => ({}) as { source?: string });
		const result = await acknowledgeSession(
			sessionId,
			await getRequestActor(c),
			typeof body.source === "string" && body.source ? body.source : undefined,
		);

		if (!result.found) return c.json({ error: "Session not found" }, 404);
		if (!result.acknowledged) {
			return c.json({ acknowledged: false, reason: result.reason });
		}
		// The person has seen the result: a settling "Your turn" push is no longer needed.
		cancelSettle(sessionId);

		// AGEN: no broadcast for an idempotent no-op — nothing changed.
		if (result.changed) {
			const session = await getSession(sessionId);
			if (session) notifySessionUpdated(session);
		}
		return c.json({ acknowledged: true });
	},
);

// DELETE /api/v1/sessions/:sessionId/acknowledge - Dashboard "mark as
// unseen" (AGEN). Clears lastUserAcknowledgedAt; see unacknowledgeSession
// for the ownership rule and classifier effects (a dismissed failure goes
// back to ERROR). Idempotent and rate-limited the same way POST is.
sessionsRouter.delete(
	"/sessions/:sessionId/acknowledge",
	requireKnownSessionForDashboardCaller,
	hookRateLimit({ bucketPrefix: "acknowledge:", onLimit: "429" }),
	async (c: Context) => {
		const sessionId = c.req.param("sessionId");
		const body = await c.req.json<{ source?: string }>().catch(() => ({}) as { source?: string });
		const result = await unacknowledgeSession(
			sessionId,
			await getRequestActor(c),
			typeof body.source === "string" && body.source ? body.source : undefined,
		);

		if (!result.found) return c.json({ error: "Session not found" }, 404);
		if (!result.unacknowledged) {
			return c.json({ unacknowledged: false, reason: result.reason });
		}

		if (result.changed) {
			const session = await getSession(sessionId);
			if (session) notifySessionUpdated(session);
		}
		return c.json({ unacknowledged: true });
	},
);

// Slice SEARCH-1: legacy GET /sessions/search was removed. The FTS5-backed
// `/api/v1/search?kinds=session&q=...` endpoint (see routes/search.ts) is the
// only supported session-search path now. Requests to the old URL fall
// through to `/sessions/:sessionId` with sessionId="search" and 404 with
// "Session not found", which is the expected behavior for the dead route.

// GET /api/v1/sessions/:sessionId/events/:eventId/context - Event context window
sessionsRouter.get("/sessions/:sessionId/events/:eventId/context", async (c) => {
	const sessionId = c.req.param("sessionId");
	const eventId = Number(c.req.param("eventId"));
	const rawAround = Number(c.req.query("around") ?? 20);
	const around = Math.max(1, Math.min(100, Number.isFinite(rawAround) ? rawAround : 20));

	if (!Number.isInteger(eventId) || eventId <= 0) {
		return c.json({ error: "Invalid eventId" }, 404);
	}
	const compact = parseFlagParam(c.req.query("compact"));
	if (compact === null) {
		return c.json({ error: "invalid_compact", value: echoed(c.req.query("compact")) }, 400);
	}

	// Verify the target event exists and belongs to this session.
	const [target] = await getDb()
		.select()
		.from(events)
		.where(and(eq(events.id, eventId), eq(events.sessionId, sessionId)))
		.limit(1);

	if (!target) {
		return c.json({ error: "Event not found" }, 404);
	}

	// Events at or before the target (includes target itself), newest first.
	const before = await getDb()
		.select()
		.from(events)
		.where(and(eq(events.sessionId, sessionId), lte(events.id, eventId)))
		.orderBy(desc(events.id))
		.limit(around + 1);

	// Events strictly after the target, oldest first.
	const after = await getDb()
		.select()
		.from(events)
		.where(and(eq(events.sessionId, sessionId), gt(events.id, eventId)))
		.orderBy(asc(events.id))
		.limit(around);

	const combined = toSessionEventDtos([...before.reverse(), ...after]);

	return c.json({ events: shapeEvents(combined, compact), target: { id: eventId } });
});

// GET /api/v1/sessions/:sessionId/claude-md - Get CLAUDE.md content from DB
sessionsRouter.get("/sessions/:sessionId/claude-md", async (c) => {
	const sessionId = c.req.param("sessionId");
	const [session] = await getDb()
		.select({
			claudeMdContent: sessions.claudeMdContent,
			claudeMdPath: sessions.claudeMdPath,
			claudeMdChecksum: sessions.claudeMdChecksum,
			claudeMdUpdatedAt: sessions.claudeMdUpdatedAt,
		})
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);

	if (!session) return c.json({ error: "Session not found" }, 404);

	return c.json({
		content: session.claudeMdContent || "",
		path: session.claudeMdPath || "",
		checksum: session.claudeMdChecksum || "",
		updatedAt: session.claudeMdUpdatedAt || null,
	});
});

// PUT /api/v1/sessions/:sessionId/claude-md - Save CLAUDE.md content to DB
sessionsRouter.put("/sessions/:sessionId/claude-md", async (c) => {
	const sessionId = c.req.param("sessionId");
	const body = await readJsonObject(c);
	if (!body || typeof body.content !== "string") return invalidBody(c);
	if (body.path !== undefined && typeof body.path !== "string") return invalidBody(c);
	const { content, path } = body as { content: string; path?: string };
	const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanEditSessionNotes);
	if (refusal) return refusal;

	const now = new Date().toISOString();
	const checksum = await computeChecksum(content);
	const updates: Record<string, unknown> = {
		claudeMdContent: content,
		claudeMdChecksum: checksum,
		claudeMdUpdatedAt: now,
	};
	if (path) updates.claudeMdPath = path;

	await getDb().update(sessions).set(updates).where(eq(sessions.sessionId, sessionId));

	return c.json({ ok: true, checksum });
});

// PUT /api/v1/sessions/:sessionId/archive - Toggle archive flag (is_archived boolean)
sessionsRouter.put("/sessions/:sessionId/archive", async (c) => {
	const sessionId = c.req.param("sessionId");
	const body = (await readJsonObject(c)) ?? {};
	// Default to archiving (true) when the caller omits the field; a field that
	// is present but not a boolean is a malformed call.
	if (body.archived !== undefined && typeof body.archived !== "boolean") return invalidBody(c);
	const archived = body.archived !== false;
	// Putting a session back in view changes nothing about a process that may still be running, so only
	// archiving meets the live-fork and open-takeover rules; unarchiving is the plain owner-or-admin one.
	const refusal = await refuseUnlessOwnerOrAdmin(
		c,
		sessionId,
		archived ? assertCanArchiveSession : assertCanRenameSession,
	);
	if (refusal) return refusal;

	await getDb()
		.update(sessions)
		.set({ isArchived: archived })
		.where(eq(sessions.sessionId, sessionId));
	await broadcastSession(sessionId);

	return c.json({ ok: true });
});

// DELETE /api/v1/sessions/:sessionId - Delete a session and its events
//
// Slice DB-1: child tables (events, managed_sessions, control_actions,
// watcher_proposals, ai_hitl_requests, ai_watcher_runs, watcher_configs)
// now reference sessions(session_id) ON DELETE CASCADE, so the single
// `delete(sessions)` is sufficient — both dialects drop children atomically
// via the cascade FK. The explicit `events` delete is belt-and-braces for
// older SQLite installs that haven't yet rebuilt FKs. ai_session_summaries
// is an eighth child with the same cascade (born with its FK on both dialects,
// not in the rebuild list), so a session's summary goes with it. So is
// managed_delivery_receipts (AGEN-83), the ninth: a deleted session's delivery
// receipts go with it. codex_approvals (AGEN-87) is the tenth. Its append-only
// audit (codex_approval_audit) has no foreign key and survives the delete; a
// BEFORE DELETE trigger on codex_approvals finalizes any audit row still pending,
// as session_deleted, or session_deleted_after_issue when an accept had been issued.
//
// We wrap the deletes in withTransaction() so any failure leaves the row
// in place rather than partially deleted.
sessionsRouter.delete("/sessions/:sessionId", async (c) => {
	const sessionId = c.req.param("sessionId");
	const refusal = await refuseUnlessOwnerOrAdmin(c, sessionId, assertCanDeleteSession);
	if (refusal) return refusal;

	await withTransaction(async (tx) => {
		// Cascade does this; explicit for older DBs that haven't yet rebuilt FKs.
		await tx.delete(events).where(eq(events.sessionId, sessionId));
		await tx.delete(sessions).where(eq(sessions.sessionId, sessionId));
	});
	bumpUsageAccessVersion();

	return c.json({ ok: true });
});

export { sessionsRouter };
