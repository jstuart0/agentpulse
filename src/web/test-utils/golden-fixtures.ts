/** Fixed data for the Classic goldens. Nothing here reads the clock; every time is an ISO string near FROZEN_NOW. */
import type { Session, SessionEvent } from "../../shared/types.js";

const MIN = 60_000;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * MIN).toISOString();

function session(over: Partial<Session> & Pick<Session, "sessionId">): Session {
	return {
		id: `row-${over.sessionId}`,
		displayName: null,
		agentType: "claude_code",
		status: "active",
		cwd: "/work/agentpulse",
		transcriptPath: null,
		model: "claude-sonnet",
		startedAt: ago(90),
		lastActivityAt: ago(2),
		endedAt: null,
		semanticStatus: null,
		currentTask: null,
		planSummary: null,
		totalToolUses: 0,
		isWorking: false,
		isPinned: false,
		gitBranch: "main",
		nameSource: "generated",
		nativeName: null,
		claudeMdContent: null,
		claudeMdPath: null,
		claudeMdUpdatedAt: null,
		notes: null,
		metadata: {},
		projectId: null,
		isArchived: false,
		lastAgentTurnCompletedAt: null,
		lastUserAcknowledgedAt: null,
		reportedHost: "build-box",
		managedSession: null,
		...over,
	} as Session;
}

/** Working, waiting (a finished turn nobody has seen), completed and failed: every card state the dashboard draws. */
export const GOLDEN_SESSIONS: Session[] = [
	session({
		sessionId: "s-working",
		displayName: "swift-falcon",
		isWorking: true,
		currentTask: "Wiring the retention prune",
		totalToolUses: 42,
		lastUserAcknowledgedAt: ago(10),
	}),
	session({
		sessionId: "s-waiting",
		displayName: "quiet-harbor",
		totalToolUses: 17,
		lastAgentTurnCompletedAt: ago(5),
		lastUserAcknowledgedAt: ago(30),
	}),
	session({
		sessionId: "s-codex",
		displayName: "amber-lantern",
		agentType: "codex_cli",
		status: "completed",
		endedAt: ago(20),
		totalToolUses: 9,
		lastUserAcknowledgedAt: ago(19),
		cwd: "/work/other-repo",
	}),
	session({
		sessionId: "s-failed",
		displayName: "broken-compass",
		status: "failed",
		endedAt: ago(15),
		totalToolUses: 3,
		gitBranch: "fix/flaky",
	}),
];

let nextEventId = 0;
export function goldenEvent(over: Partial<SessionEvent>): SessionEvent {
	return {
		id: ++nextEventId,
		sessionId: "s-working",
		eventType: "UserPromptSubmit",
		category: "prompt",
		source: "hook",
		content: "Add the layout switch",
		isNoise: false,
		createdAt: ago(40),
		...over,
	} as SessionEvent;
}

export function goldenEvents(): SessionEvent[] {
	nextEventId = 0;
	return [
		goldenEvent({ content: "Add the layout switch", createdAt: ago(40) }),
		goldenEvent({
			eventType: "PostToolUse",
			category: "tool_event",
			toolName: "Bash",
			content: "bun run typecheck",
			createdAt: ago(35),
		}),
		goldenEvent({
			eventType: "Stop",
			category: "progress_update",
			content: "Typecheck passes; the switch is in Settings.",
			createdAt: ago(30),
		}),
	];
}
