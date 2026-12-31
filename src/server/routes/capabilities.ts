import { Hono } from "hono";
import pkg from "../../../package.json" with { type: "json" };
import { parseForkOptionsRequest } from "../../shared/session-resume.js";
import { updateStatusFor } from "../../shared/update-status.js";
import { SCOPE_INGEST, SCOPE_MANAGE, SCOPE_OBSERVE, SCOPE_RESPOND } from "../auth/api-key.js";
import { getAuthUser, requireAuth } from "../auth/middleware.js";
import {
	requireOperatorScope,
	resolveEffectiveRole,
	scopesIncludeManage,
} from "../auth/route-scope-policy.js";
import { insecureCookiesInEffect } from "../auth/session-cookie.js";
import { config } from "../config.js";
import { isAiActive, isAiBuildEnabled, isVectorSearchActive } from "../services/ai/feature.js";
import { getDefaultProvider } from "../services/ai/providers-service.js";
import { forkToolDetailAvailable } from "../services/fork-tool-detail.js";
import { getMode } from "../services/instance-mode.js";
import { type PushAvailability, pushAvailability } from "../services/push/push-runtime.js";
import { getUpdateStatus } from "../services/update-check.js";

/** Bumped when a client-visible contract changes incompatibly; clients gate on it before the feature flags. */
export const CAPABILITIES_API_LEVEL = 1;

/** What makes a feature true: a mounted HTTP route, or the WebSocket upgrade path. */
export type CapabilityProof =
	| { kind: "route"; method: string; path: string }
	| { kind: "ws" }
	/** The bind body accepts this fork-option key: the option exists, not merely that `/bind` is mounted. */
	| { kind: "bindBodyKey"; key: string };

/** Whether the bind body's validator accepts `{ [key]: true }` as its fork options; what a `bindBodyKey` proof is held to. */
export function bindBodyKeyAccepted(key: string): boolean {
	return parseForkOptionsRequest({ [key]: true }) !== null;
}

export interface CapabilityFeature {
	/** Key under `features` in the response. */
	name: string;
	/** What proves the feature exists; capabilities.test.ts checks each is mounted. */
	proof: CapabilityProof;
	/** The advertised value; `true` unless the feature carries a parameter. */
	value: true | Record<string, unknown>;
	/** Push event names this feature makes the server able to send. */
	pushEvents?: readonly string[];
	/**
	 * Advertised only while this holds (the route is mounted either way). Absent means always. It is
	 * judged against one snapshot of the server's state, taken once per request, so a flag and the
	 * data that travels with it can never disagree.
	 */
	isAvailable?: (snapshot: CapabilitySnapshot) => boolean;
}

/**
 * Every capability the server advertises, each added by the phase that mounts
 * its route. A flag with no mounted route behind it is a lie a client would
 * act on, so the proof is part of the entry.
 */
export const CAPABILITY_FEATURES: readonly CapabilityFeature[] = [
	{ name: "wsNativeAuth", proof: { kind: "ws" }, value: true },
	{ name: "wsMobileProfile", proof: { kind: "ws" }, value: true },
	{
		name: "pairing",
		proof: { kind: "route", method: "POST", path: "/pairing-codes" },
		value: true,
	},
	{
		name: "devices",
		proof: { kind: "route", method: "POST", path: "/devices" },
		value: true,
	},
	{
		name: "respondAck",
		proof: { kind: "route", method: "POST", path: "/sessions/:sessionId/acknowledge" },
		value: true,
	},
	{
		// An approved prompt is forwarded to the agent and its delivery state can be read.
		name: "hitlForwarding",
		proof: { kind: "route", method: "GET", path: "/ai/proposals/:id/delivery" },
		value: true,
	},
	{
		// A finished Ask reply the phone wasn't connected for is pushed as `ask_reply`.
		name: "askReplyPush",
		proof: { kind: "route", method: "POST", path: "/ai/ask/threads/:id/cancel" },
		value: true,
		pushEvents: ["ask_reply"],
	},
	{
		name: "inboxChanged",
		proof: { kind: "ws" },
		value: true,
	},
	{
		// A respond key may approve or decline (never write a prompt).
		name: "respondDecisions",
		proof: { kind: "route", method: "POST", path: "/ai/proposals/:id/decision" },
		value: true,
	},
	{
		// GET /sessions?view=card
		name: "sessionCardView",
		proof: { kind: "route", method: "GET", path: "/sessions" },
		value: true,
	},
	{
		// GET /sessions/:id?eventsLimit=&compact=&omit=
		name: "detailEventsLimit",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId" },
		value: true,
	},
	{
		// GET /sessions/:id/timeline?beforeId=&compact=, and the same compact form on the event context
		name: "timelineKeyset",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/timeline" },
		value: true,
	},
	{
		// GET /sessions/:id/file-changes and /file-changes/detail: what each prompt changed (AGEN-183)
		name: "fileChanges",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/file-changes" },
		value: true,
	},
	{
		// GET /sessions/:id/usage, GET /sessions/usage and the `usage` field on session rows (AGEN-164)
		name: "sessionUsage",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/usage" },
		value: true,
	},
	{
		// GET /sessions/stats carries completedToday, failedToday and launchesToday
		name: "statsToday",
		proof: { kind: "route", method: "GET", path: "/sessions/stats" },
		value: true,
	},
	{
		// GET /ai/ask/threads for a respond key: the caller's own threads only (D74).
		name: "askThreadsList",
		proof: { kind: "route", method: "GET", path: "/ai/ask/threads" },
		value: true,
	},
	{
		// Compact events keep the hook's duration and outcome in `rawPayload` (see event-compact.ts).
		name: "compactToolOutcome",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/timeline" },
		value: true,
	},
	{
		// A person can read and answer a managed Codex session's command and file-change approvals. Judged per
		// runtime (the list's `host`), so this is advertised whenever the routes are mounted.
		name: "codexApprovals",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/approvals" },
		value: true,
	},
	{
		// The same for a takeover fork of a Claude Code session (AGEN-117): the same routes carry its requests.
		name: "claudeApprovals",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/approvals" },
		value: true,
	},
	{
		// A signed-in person can continue (fork) an observed Claude Code session on a host (AGEN-117): the route that
		// takes it over. Whether a given session or host can is judged per request and answered with a refusal code.
		name: "claudeTakeover",
		proof: { kind: "route", method: "POST", path: "/sessions/:sessionId/bind" },
		value: true,
	},
	{
		// A person can stop what a continued Claude session is doing and keep it open (AGEN-119).
		name: "claudeStopTurn",
		proof: { kind: "route", method: "POST", path: "/sessions/:sessionId/interrupt" },
		value: true,
	},
	{
		// Cross-session analysis reports (AGEN-165); the Labs flag and the AI state are judged per request.
		name: "analysisReports",
		proof: { kind: "route", method: "POST", path: "/ai/analysis/runs" },
		value: true,
	},
	{
		// The daily work log (AGEN-166); the Labs flag and the AI state are judged per request.
		name: "analysisWorklog",
		proof: { kind: "route", method: "GET", path: "/ai/worklog/settings" },
		value: true,
	},
	{
		// Editing, choosing and deleting versions of a day's log; they ship together.
		name: "analysisWorklogEdit",
		proof: { kind: "route", method: "POST", path: "/ai/worklog/days/:date/edits" },
		value: true,
	},
	{
		// `stuck` and `risky` pushes from the health job; it runs only while AI is active, beside push.
		name: "healthPush",
		proof: { kind: "route", method: "GET", path: "/ai/inbox" },
		value: true,
		pushEvents: ["stuck", "risky"],
		isAvailable: (snapshot) => snapshot.push.available && snapshot.aiActive,
	},
	{
		// A `daily_digest` push at the device's own digestHour; same availability as the health job (push on and AI active).
		name: "digestPush",
		proof: { kind: "route", method: "GET", path: "/ai/digest" },
		value: true,
		pushEvents: ["daily_digest"],
		isAvailable: (snapshot) => snapshot.push.available && snapshot.aiActive,
	},
	{
		// Needs a configured relay and the instance secrets key; `push.relayOrigin` travels with it.
		name: "mobilePush",
		proof: { kind: "route", method: "POST", path: "/devices/:id/test" },
		value: true,
		isAvailable: (snapshot) => snapshot.push.available,
	},
	// AGEN-123
	{
		// A signed-in owner or admin can open what each tool call of a continued Claude session ran. Advertised
		// only while the secrets key that encrypts the detail is set; the routes are mounted either way.
		name: "forkToolDetail",
		proof: { kind: "route", method: "GET", path: "/sessions/:sessionId/tool-calls" },
		value: true,
		isAvailable: () => forkToolDetailAvailable(),
	},
	{
		// AGEN-121: the bind body accepts the `mcp` fork option, so a continued Claude session can start the servers in
		// the person's fork MCP file. Whether a given host can is the host's `claude_fork_mcp` feature.
		name: "claudeForkMcp",
		proof: { kind: "bindBodyKey", key: "mcp" },
		value: true,
	},
	{
		// AGEN-120 (append-only registry): a person can ask for subagents on a continued Claude session. The proof is the bind body's key,
		// not just the route: it says the option exists. Whether a host can apply it is its `claude_fork_subagents` feature.
		name: "claudeForkSubagents",
		proof: { kind: "bindBodyKey", key: "subagents" },
		value: true,
	},
	{
		// AGEN-155: `update` carries whether a newer release exists. The check route proves the feature; `state` is open-valued.
		name: "updateStatus",
		proof: { kind: "route", method: "POST", path: "/update/check" },
		value: true,
	},
	{
		// S12 (append-only registry): session rows carry `waitKind` and `watcherOpen`, `GET /sessions?attention=blocked`
		// lists the Blocked set, and `stats.attention` counts it. What a caller may see is per row (an absent
		// `watcherOpen` means unknown), so this says the server can, not that this caller gets every part.
		name: "sessionAttention",
		proof: { kind: "route", method: "GET", path: "/sessions" },
		value: true,
	},
	{
		// The "Your turn" push is sent once, after the agent has settled, and an every-turn push (`turn_ended`) is a
		// separate opt-in. Same availability as every push feature: a configured relay.
		name: "settledTurnPush",
		proof: { kind: "route", method: "POST", path: "/devices/:id/test" },
		value: true,
		pushEvents: ["turn_ended"],
		isAvailable: (snapshot) => snapshot.push.available,
	},
];

/** What the availability checks may look at; read once per request. */
export interface CapabilitySnapshot {
	push: PushAvailability;
	/** Whether AI is built in, switched on and not paused: the health and digest jobs send nothing otherwise. */
	aiActive: boolean;
}

export function advertisedFeatures(snapshot: CapabilitySnapshot): readonly CapabilityFeature[] {
	return CAPABILITY_FEATURES.filter((f) => f.isAvailable?.(snapshot) ?? true);
}

const capabilitiesRouter = new Hono();
capabilitiesRouter.use("*", requireAuth());
capabilitiesRouter.use("*", requireOperatorScope());

// GET /api/v1/capabilities - what this server can do and who is asking. Read by
// native clients on connect, before they decide which screens to offer. Observe
// keys can read it, so it carries booleans and labels only: no labs flags, no
// provider name, model or URL (only the provider kind), no key material.
capabilitiesRouter.get("/capabilities", async (c) => {
	const authUser = await getAuthUser(c);
	const mode = await getMode();
	const aiBuild = isAiBuildEnabled();
	const provider = aiBuild ? await getDefaultProvider() : null;
	const aiActive = await isAiActive();
	const snapshot: CapabilitySnapshot = { push: pushAvailability(), aiActive };
	const push = snapshot.push;
	const features = advertisedFeatures(snapshot);
	// The install kind, track, last result and (phase 5) local apply state are for people who operate the server.
	const effectiveRole = authUser ? await resolveEffectiveRole(authUser, mode) : null;
	const mayOperate =
		effectiveRole === "admin" ||
		(authUser?.source === "api_key" && scopesIncludeManage(authUser.scopes ?? []));
	// `localApply` is for an effective admin who is a person or holds `manage`, in both modes: a member's manage
	// key, and an admin's key that is only `respond` or `observe`, read the rest and not that.
	const holdsManage = authUser?.source !== "api_key" || scopesIncludeManage(authUser.scopes ?? []);
	const update = updateStatusFor(getUpdateStatus(), {
		operator: mayOperate,
		localApply: effectiveRole === "admin" && holdsManage,
	});

	return c.json({
		apiLevel: CAPABILITIES_API_LEVEL,
		version: pkg.version,
		mode,
		auth: {
			required: !config.disableAuth,
			scopes: [SCOPE_INGEST, SCOPE_MANAGE, SCOPE_OBSERVE, SCOPE_RESPOND],
			insecureCookies: insecureCookiesInEffect(),
		},
		caller: authUser
			? {
					source: authUser.source,
					userId: authUser.userId,
					role: authUser.role ?? null,
					effectiveRole: await resolveEffectiveRole(authUser, mode),
					scopes: authUser.scopes ?? null,
				}
			: null,
		ai: {
			build: aiBuild,
			active: aiActive,
			provider: provider?.kind ?? null,
			vectorSearch: await isVectorSearchActive(),
		},
		features: Object.fromEntries(features.map((f) => [f.name, f.value])),
		// Present only with features.mobilePush, so a client that sees the flag always has the origin.
		...(push.available ? { push: { relayOrigin: push.relayOrigin } } : {}),
		pushEvents: [...new Set(features.flatMap((f) => f.pushEvents ?? []))],
		// From memory. `state` is open-valued on the wire: a client maps a name it doesn't know to "unknown".
		update,
	});
});

export { capabilitiesRouter };
