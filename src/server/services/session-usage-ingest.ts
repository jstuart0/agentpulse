/**
 * The decision half of `POST /api/v1/hooks/usage` (AGEN-164): everything after auth, the size cap and the
 * rate limits. Touches no lifecycle field, no `lastActivityAt`, no event, and broadcasts nothing; every
 * refusal is a counter here and a quiet `200 { ok, recorded: 0, retry }` at the route.
 */
import { eq, or } from "drizzle-orm";
import { CODEX_RUN_KEY, parseUsageReport } from "../../shared/agent-usage.js";
import { getDb } from "../db/client.js";
import { managedSessions, sessions } from "../db/schema/index.js";
import { judgeUsageWrite } from "./authorization.js";
import { isCleanIngestName, refuseSessionIdForStorage } from "./ingest-redaction.js";
import { bumpUsageCounter } from "./session-usage-counters.js";
import { recordUsage } from "./session-usage.js";

export interface UsageIngestAnswer {
	recorded: number;
	/** True when the session isn't known yet, or its owner changed mid-post: send again later. */
	retry: boolean;
}

export interface UsageIngestInput {
	body: unknown;
	/** The posting key's owner and the key itself (from requireApiKey). */
	posting: { ownerUserId: string | null; ingestKeyId: string | null };
	/** `X-AgentPulse-Origin` is the Codex observer's. */
	fromCodexObserver: boolean;
	nowMs: number;
}

/** The run key of the relay's Claude transcript totals. */
export const CLAUDE_RELAY_RUN_KEY = "transcript";

const NOTHING: UsageIngestAnswer = { recorded: 0, retry: false };

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The session id the body names, or null for an unreadable body (counted `invalidBody`). */
export function usageBodySessionId(body: unknown): string | null {
	if (!isRecord(body) || typeof body.session_id !== "string" || body.session_id === "") return null;
	return body.session_id;
}

export async function ingestUsage(input: UsageIngestInput): Promise<UsageIngestAnswer> {
	const { body, posting, nowMs } = input;
	const sessionId = usageBodySessionId(body);
	if (!isRecord(body) || sessionId === null || !isRecord(body.usage)) {
		bumpUsageCounter("invalidBody");
		return NOTHING;
	}
	if (refuseSessionIdForStorage(sessionId)) {
		bumpUsageCounter("refused");
		return NOTHING;
	}
	const parsed = parseUsageReport(body.usage, nowMs, isCleanIngestName);
	if ("refused" in parsed) {
		bumpUsageCounter("refused");
		return NOTHING;
	}
	bumpUsageCounter("entryRefused", parsed.entryRefusals);
	const { report } = parsed;
	if (report.entries.length === 0) return NOTHING;

	const db = getDb();
	const [row] = await db
		.select({
			agentType: sessions.agentType,
			ownerUserId: sessions.ownerUserId,
			ingestKeyId: sessions.ingestKeyId,
			metadata: sessions.metadata,
		})
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	if (!row) {
		bumpUsageCounter("unknownSession");
		return { recorded: 0, retry: true };
	}
	// Who may write is judged before anything else about the row is revealed: in team mode a key that may not
	// write answers exactly what an unknown session answers (`retry: true`), so a refusal is no existence
	// oracle for fork, managed or foreign sessions.
	if ((await judgeUsageWrite({ sessionId, ...row }, posting)) === "drop") {
		bumpUsageCounter("foreignKey");
		return { recorded: 0, retry: true };
	}
	const meta = (row.metadata ?? {}) as Record<string, unknown>;
	if (typeof meta.forkedFromSessionId === "string" && meta.forkedFromSessionId !== "") {
		bumpUsageCounter("fork");
		return NOTHING;
	}
	// This route takes Codex from the observer and Claude from the relay's transcript reader (any other
	// origin), and the report must match the row. A Claude report is cumulative under the one run key
	// "transcript", so the relay's totals max-merge into one row per model.
	const fromObserver =
		input.fromCodexObserver &&
		report.agent === "codex_cli" &&
		report.accounting === "openai" &&
		report.merge === "cumulative" &&
		row.agentType === "codex_cli" &&
		report.entries.every((e) => e.runKey === CODEX_RUN_KEY);
	const fromRelay =
		!input.fromCodexObserver &&
		report.agent === "claude_code" &&
		report.accounting === "anthropic" &&
		report.merge === "cumulative" &&
		row.agentType === "claude_code" &&
		report.entries.every((e) => e.runKey === CLAUDE_RELAY_RUN_KEY);
	const source = fromObserver ? "codex_observer" : "claude_relay";
	if (!fromObserver && !fromRelay) {
		bumpUsageCounter("agentNotAccepted");
		return NOTHING;
	}
	const [managed] = await db
		.select({ sessionId: managedSessions.sessionId })
		.from(managedSessions)
		.where(
			or(eq(managedSessions.sessionId, sessionId), eq(managedSessions.providerThreadId, sessionId)),
		)
		.limit(1);
	if (managed) {
		bumpUsageCounter("managed");
		return NOTHING;
	}
	const result = await recordUsage({
		sessionId,
		source,
		report,
		nowMs,
		attribution: {
			kind: "ingest",
			judgedOwnerUserId: row.ownerUserId ?? null,
			judgedIngestKeyId: row.ingestKeyId ?? null,
		},
	});
	if (result.status === "refused") {
		if (result.reason === "attributionChanged" || result.reason === "session_missing") {
			bumpUsageCounter(
				result.reason === "attributionChanged" ? "attributionChanged" : "unknownSession",
			);
			return { recorded: 0, retry: true };
		}
		bumpUsageCounter("managed");
		return NOTHING;
	}
	bumpUsageCounter("recorded", result.recorded);
	return { recorded: result.recorded, retry: false };
}
