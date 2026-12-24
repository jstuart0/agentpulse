/**
 * The decision half of `POST /supervisors/:id/managed-sessions/:sessionId/usage` (AGEN-164, managed plan):
 * what a supervisor reports about a session it owns. The route has already judged the credential and the
 * ownership; this decides the source from the launch, checks the report against it and records it. Every
 * refusal is a fixed code, never a reason from the body.
 */
import { parseUsageReport } from "../../shared/agent-usage.js";
import type { UsageSource } from "../../shared/agent-usage.js";
import { isCleanIngestName } from "./ingest-redaction.js";
import { bumpUsageCounter } from "./session-usage-counters.js";
import { recordUsage } from "./session-usage.js";

export type ManagedUsageRefusal = "invalid_body" | "agent_mismatch" | "session_not_owned";

export type ManagedUsageAnswer =
	| { ok: true; recorded: number }
	| { ok: false; error: ManagedUsageRefusal };

export interface ManagedUsageInput {
	supervisorId: string;
	sessionId: string;
	/** The parsed JSON body, `{ session_id, usage }`. */
	body: unknown;
	isFork: boolean;
	/** `launch.agentType`, never the session row's. */
	launchAgentType: string | null;
	nowMs: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The source the server decides for a managed session, and the merge mode that source requires. */
export function managedUsageSource(
	launchAgentType: string | null,
	isFork: boolean,
): { source: UsageSource; merge: "cumulative" | "additive" } | null {
	if (launchAgentType === "codex_cli") return { source: "codex_managed", merge: "cumulative" };
	if (launchAgentType === "claude_code") {
		return isFork
			? { source: "claude_stream", merge: "cumulative" }
			: { source: "claude_headless", merge: "additive" };
	}
	return null;
}

export async function ingestManagedUsage(input: ManagedUsageInput): Promise<ManagedUsageAnswer> {
	const { body, sessionId, supervisorId, nowMs } = input;
	if (!isRecord(body) || !isRecord(body.usage) || body.session_id !== sessionId) {
		bumpUsageCounter("invalidBody");
		return { ok: false, error: "invalid_body" };
	}
	const decided = managedUsageSource(input.launchAgentType, input.isFork);
	const parsed = parseUsageReport(body.usage, nowMs, isCleanIngestName);
	if ("refused" in parsed) {
		bumpUsageCounter("refused");
		return { ok: false, error: "invalid_body" };
	}
	bumpUsageCounter("entryRefused", parsed.entryRefusals);
	const { report } = parsed;
	if (!decided || report.agent !== input.launchAgentType) {
		bumpUsageCounter("agentNotAccepted");
		return { ok: false, error: "agent_mismatch" };
	}
	if (report.merge !== decided.merge) {
		bumpUsageCounter("refused");
		return { ok: false, error: "invalid_body" };
	}
	if (report.entries.length === 0) return { ok: true, recorded: 0 };
	const result = await recordUsage({
		sessionId,
		source: decided.source,
		report,
		nowMs,
		attribution: { kind: "managed", supervisorId },
	});
	if (result.status === "refused") return { ok: false, error: "session_not_owned" };
	bumpUsageCounter("recorded", result.recorded);
	return { ok: true, recorded: result.recorded };
}
