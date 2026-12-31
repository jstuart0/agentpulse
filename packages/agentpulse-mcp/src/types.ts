/**
 * Vendored wire-type closure (AGEN-12 follow-on, D3 — package extraction
 * campaign 2026-07-23-deliver-agentpulse-mcp-package, Phase 2).
 *
 * These types describe the wire contract of AgentPulse >= MIN_SERVER_VERSION
 * (see scopes.ts) as seen by this MCP client — response shapes only, no
 * server internals. Each type's canonical (server-side) source is named
 * below. Changing a server response shape is a cross-consumer change (this
 * file + src/web/lib/api.ts, which independently vendors its own client
 * view) and must either stay backward-compatible or bump MIN_SERVER_VERSION.
 *
 * This is a deliberate one-way vendor, not a shared package (D3 option A
 * over option B — a shared types package is revisited only if a
 * third consumer of these wire types appears). The closure below is the
 * transitive dependency set of every type this module's client (client.ts)
 * and its tools/test files reference — not just the ~20 directly imported
 * names.
 *
 * Canonical sources:
 *   - 43 types from src/shared/types.ts (server-canonical shared shapes)
 *   - SessionIntelligence, HealthState, HealthReasonCode from
 *     src/server/services/ai/classifier.ts
 *   - Digest, RepoDigest, RepoDigestSession from
 *     src/server/services/ai/digest-service.ts
 *   - HitlRequestRecord, HitlStatus from
 *     src/server/services/ai/hitl-service.ts
 *   - RecommendedLaunch from src/server/services/ai/launch-recommender.ts
 *   - SearchResult, SearchHit, SearchRowKind from
 *     src/server/services/search/types.ts
 *   - ActionRequest, ActionRequestStatus from
 *     src/server/services/ai/action-requests-service.ts (payload
 *     deliberately simplified — see the comment at ActionRequest below)
 */

// ─── Literal unions (self-contained; mirror src/shared/constants.ts's
//     `as const` tuples and src/shared/types.ts's inline unions) ─────────

export type AgentType = "claude_code" | "codex_cli" | "copilot_cli" | "opencode";
// Agent types AgentPulse can launch a process for — a subset of AgentType
// (D5, mirrors src/shared/types.ts's LaunchableAgentType). "copilot_cli" is
// observe-only (F23), and so is "opencode" (AGEN-141): both are in AgentType, deliberately not here.
export type LaunchableAgentType = "claude_code" | "codex_cli";
export type ApprovalPolicy = "default" | "suggest" | "auto" | "manual" | "untrusted" | "on-failure";
export type SandboxMode = "default" | "workspace-write" | "read-only" | "danger-full-access";
export type SemanticStatus =
	| "researching"
	| "implementing"
	| "testing"
	| "debugging"
	| "reviewing"
	| "documenting"
	| "planning"
	| "waiting";
export type SessionStatus = "active" | "idle" | "completed" | "failed" | "archived";
export type HitlReplyKind = "approve" | "decline" | "custom";
export type NotificationChannelKind = "telegram" | "discord" | "webhook" | "email";
export type SessionMutationKind = "stop" | "archive" | "delete";
export type AskThreadOrigin = "web" | "telegram";
export type ActionRequestDecision = "applied" | "declined";
export type LaunchMode = "interactive_terminal" | "headless" | "managed_codex";
export type ProviderSyncState = "pending" | "synced" | "failed";
export type LaunchRoutingPolicy = "manual_target" | "first_capable_host";
export type ControlActionType =
	| "stop"
	| "retry"
	| "fork"
	| "resume"
	| "rename"
	| "prompt"
	| "cleanup_workarea"
	| "interrupt";
export type ControlActionStatus = "queued" | "running" | "succeeded" | "failed";
export type EventSource =
	| "observed_hook"
	| "observed_status"
	| "observed_transcript"
	| "managed_control"
	| "launch_system";
export type ManagedState =
	| "pending"
	| "interactive_terminal"
	| "headless"
	| "managed"
	| "linked"
	| "degraded"
	| "stopped"
	| "completed"
	| "failed";
export type SupervisorStatus = "connected" | "stale" | "offline";
export type LaunchRequestStatus =
	| "draft"
	| "queued"
	| "validated"
	| "rejected"
	| "launching"
	| "awaiting_session"
	| "running"
	| "completed"
	| "failed"
	| "cancelled";
export type DecisionKind = "continue" | "ask" | "report" | "stop" | "wait";
export type InboxSeverity = "normal" | "high" | "info";

export type EventCategory =
	| "prompt"
	| "assistant_message"
	| "progress_update"
	| "plan_update"
	| "tool_event"
	| "status_update"
	| "system_event"
	| "permission_event"
	| "ai_proposal_pending"
	| "ai_proposal"
	| "ai_report"
	| "ai_hitl_request"
	| "ai_hitl_response"
	| "ai_continue_sent"
	| "ai_continue_blocked"
	| "ai_error";

// ─── Structural shapes ────────────────────────────────────────────────

export interface Project {
	id: string;
	name: string;
	cwd: string;
	githubRepoUrl: string | null;
	defaultAgentType: LaunchableAgentType | null;
	defaultModel: string | null;
	defaultLaunchMode: LaunchMode | null;
	notes: string | null;
	tags: string[];
	isFavorite: boolean;
	metadata: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
}

/**
 * Observe-safe reduction of Project (AIMR-214 Phase A / F23 follow-up):
 * id/name/defaults only, with githubRepoUrl reduced to origin+pathname
 * (userinfo, query, and fragment stripped). See routes/projects.ts's
 * GET /projects/summary and route-scope-policy.ts's OBSERVE_READ_PATHS entry.
 * Full Project (notes/metadata/cwd/unredacted githubRepoUrl) stays
 * manage-only.
 */
export interface ProjectSummary {
	id: string;
	name: string;
	defaultAgentType: AgentType | null;
	defaultModel: string | null;
	defaultLaunchMode: LaunchMode | null;
	githubRepoUrl: string | null;
}

export interface ResolvedProjectData {
	id: string;
	name: string;
	cwd: string;
	defaultAgentType: LaunchableAgentType | null;
	defaultModel: string | null;
	defaultLaunchMode: LaunchMode | null;
}

export type HostControlState = "live" | "offline" | "gone";

export interface HostControl {
	state: HostControlState;
	/** The host's last heartbeat; null when it is gone or never beat. */
	lastSeenAt: string | null;
}

export interface ManagedSession {
	sessionId: string;
	launchRequestId: string;
	supervisorId: string;
	providerSessionId: string | null;
	providerThreadId: string | null;
	managedState: ManagedState;
	correlationSource: string | null;
	desiredThreadTitle: string | null;
	providerThreadTitle: string | null;
	providerSyncState: ProviderSyncState;
	providerSyncError: string | null;
	lastProviderSyncAt: string | null;
	providerProtocolVersion: string | null;
	providerCapabilitySnapshot: Record<string, unknown> | null;
	activeControlActionId: string | null;
	controlLockExpiresAt: string | null;
	hostName: string | null;
	hostAffinityReason: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface Session {
	id: string;
	sessionId: string;
	displayName: string | null;
	agentType: AgentType;
	status: SessionStatus;
	cwd: string | null;
	transcriptPath: string | null;
	model: string | null;
	startedAt: string;
	lastActivityAt: string;
	endedAt: string | null;
	semanticStatus: SemanticStatus | null;
	currentTask: string | null;
	planSummary: string[] | null;
	totalToolUses: number;
	isWorking: boolean;
	isPinned: boolean;
	gitBranch: string | null;
	claudeMdContent: string | null;
	claudeMdPath: string | null;
	claudeMdUpdatedAt: string | null;
	notes: string | null;
	metadata: Record<string, unknown>;
	projectId: string | null;
	isArchived: boolean;
	// Acknowledgement model (WAITING vs IDLE): when the agent last finished a
	// turn (Stop) and when the user last acknowledged a result. Optional for
	// backward-compat with a server predating the columns; a current server
	// always sends both (null until the session has seen the event).
	lastAgentTurnCompletedAt?: string | null;
	lastUserAcknowledgedAt?: string | null;
	/**
	 * The machine name a relay or the Codex observer reported for this session.
	 * Display only: self-declared by the sender, so unauthenticated. Null when
	 * none was reported. Optional: an older server won't send it.
	 */
	reportedHost?: string | null;
	/** When the turn now in progress began; null between turns. Optional: an older server won't send it. */
	currentTurnStartedAt?: string | null;
	/**
	 * The machine the session is on, as the dashboard filters and groups it: the
	 * supervisor's host name for a supervisor-launched session, else
	 * `reportedHost`, else null. Display and filtering only. Present on list
	 * rows; absent from the detail response and from an older server.
	 */
	machine?: string | null;
	managedSession?: ManagedSession | null;
	/** Detail response only, and only for a managed session: whether its host can take a stop or a prompt. Absent means "can't tell". */
	hostControl?: HostControl;
	managed?: boolean;
	// F86 (ian mid-build, D14/Phase 2): optional for backward-compat with a
	// server predating mapSessionDto — a get_session response from a
	// current server always includes both. compactSessionRow (list_sessions)
	// intentionally omits them.
	nameSource?: "user" | "native" | "generated";
	nativeName?: string | null;
	/**
	 * Derived from owner_user_id / ingest_key_id (mapSessionDto): "user" when
	 * the session has an owner, "service" when it's unowned but a service
	 * key's event created or filled it, "unassigned" when both are still
	 * null. Optional: an older server won't send it.
	 */
	ownerKind?: "user" | "service" | "unassigned";
	/**
	 * The user who owns this session; null when unassigned. Optional: an
	 * older server may not send it.
	 */
	ownerUserId?: string | null;
	/**
	 * The dashboard's WORKING / WAITING / IDLE / ERROR / COMPLETED state
	 * (mapSessionDto via getOperationalStatus). Optional: an older server
	 * won't send it. Vendored literal union — this package can't import
	 * src/shared's OperationalStatus type.
	 */
	operationalStatus?: "waiting" | "working" | "idle" | "error" | "completed";
	/** On a session AgentPulse made by continuing an observed Claude Code session: the id it was forked from. Absent otherwise and from an older server. */
	forkedFromSessionId?: string;
	/** With `forkedFromSessionId`: the mode the host picked for this fork from its Claude login, per fork. `restricted` ignores the person's own Claude settings; `ask` leaves them in force. */
	forkPermissionBranch?: "ask" | "restricted";
	/** On the observed session a fork was made from, detail response only: the newest fork, its name and whether it is still live. */
	continuedIn?: { sessionId: string; name: string | null; live: boolean };
	/** On a continued session, detail response only: the observed session it was forked from, by name, and whether it is still there, archived or deleted. Absent from an older server ("can't tell"). */
	continuedFrom?: {
		sessionId: string;
		name: string | null;
		state: "available" | "archived" | "deleted";
	};
	/** Token usage and an estimated cost (AGEN-164): a brief on list rows, the summary on the detail. Absent when none, unreadable, or from an older server. */
	usage?: SessionUsageBrief | SessionUsageSummary;
}

/** Usage on a list or card row. `estCostUsd` is null when no row could be priced. */
export interface SessionUsageBrief {
	totalTokens: number;
	estCostUsd: number | null;
	costLowerBound: boolean;
}

/** Usage on the session detail. `unpricedTokens` is the billable tokens of rows with no price. */
export interface SessionUsageSummary extends SessionUsageBrief {
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	unpricedTokens: number;
	models: string[];
	updatedAt: string;
	contextTokens?: number;
	contextWindow?: number;
}

export interface UsageAggregateModel {
	model: string;
	totalTokens: number;
	estCostUsd: number | null;
	costLowerBound: boolean;
	sessions: number;
}

export interface UsageAggregateSession {
	sessionId: string;
	displayName: string | null;
	totalTokens: number;
	estCostUsd: number | null;
	costLowerBound: boolean;
}

/** `GET /sessions/usage`: lifetime totals of the sessions with usage updated in the window (AGEN-164). */
export interface UsageAggregate {
	ownerScope: OwnerScopeEcho;
	hostFilter: HostFilterEcho;
	since: string;
	totals: {
		sessions: number;
		totalTokens: number;
		estCostUsd: number | null;
		costLowerBound: boolean;
		unpricedTokens: number;
	};
	byModel: UsageAggregateModel[];
	other?: UsageAggregateModel;
	topSessions: UsageAggregateSession[];
	degraded?: boolean;
}

/** One Codex rate-limit window. `resetsAt` is ISO or null. */
export interface SupervisorRateLimitWindow {
	windowMinutes: number;
	usedPercent: number;
	resetsAt: string | null;
}

/** A host's Codex 5-hour and weekly windows as it last reported them. */
export interface SupervisorRateLimits {
	observedAt: string;
	windows: SupervisorRateLimitWindow[];
}

export interface SessionEvent {
	id: number;
	sessionId: string;
	eventType: string;
	category: EventCategory | null;
	source: EventSource;
	content: string | null;
	isNoise: boolean;
	providerEventType: string | null;
	toolName: string | null;
	toolInput: Record<string, unknown> | null;
	toolResponse: string | null;
	rawPayload: Record<string, unknown>;
	createdAt: string;
	/** When the sender says the event happened; display only, omitted when unknown. */
	occurredAt?: string;
}

/**
 * The owner scope a server says it applied. Vendored from
 * src/shared/owner-scope.ts (OwnerScopeEcho): this package can't import it.
 * `me` carries the user id it resolved to.
 */
export interface OwnerScopeEcho {
	kind: "all" | "me" | "user" | "unassigned" | "service";
	userId?: string;
}

/**
 * The machine filter a server says it applied. Vendored from
 * src/shared/machine-scope.ts (HostFilterEcho): this package can't import it.
 */
export type HostFilterEcho = { kind: "all" } | { kind: "unknown" } | { kind: "host"; host: string };

/** The dashboard's three tab sizes; they partition the sessions in scope. */
export interface SessionTabCounts {
	active: number;
	completed: number;
	archived: number;
}

export interface DashboardStats {
	/** The owner scope the server applied. Absent on a server that predates owner scoping. */
	ownerScope?: OwnerScopeEcho;
	/** The machine filter the server applied. Absent on a server that predates the machine filter. */
	hostFilter?: HostFilterEcho;
	/** Every session in the applied scope. Absent on an older server. */
	total?: number;
	/** Sessions in the applied scope the scratch exclusion left out; 0 without it. Absent on an older server. */
	scratchHidden?: number;
	activeSessions: number;
	totalSessionsToday: number;
	totalToolUsesToday: number;
	byAgentType: Record<AgentType, number>;
	/** Server-side counts for the Completed/Archived tab badges (AGEN). */
	completedCount: number;
	archivedCount: number;
	/** The three tab sizes; they partition `total`. Absent on an older server. */
	tabCounts?: SessionTabCounts;
	/** Completed sessions last active within each window (the Recent tab). Absent on an older server. */
	recentCounts?: Record<"24h" | "7d" | "30d", number>;
	/** The waiting/working/idle/error counts. Optional: an older server doesn't send them. */
	operational?: Record<"waiting" | "working" | "idle" | "error", number>;
	/** True when the server's candidate scan hit its cap and the operational counts may under-report. */
	truncated?: boolean;
	/** Sessions that ended today without failing, and failed ones. Absent on an older server. */
	completedToday?: number;
	failedToday?: number;
	/** Launches requested today in the applied scope. Absent on an older server. */
	launchesToday?: number;
	/** When "today" began: the server's local midnight, as an ISO instant. Absent on an older server. */
	todayStartsAt?: string;
}

/**
 * GET /auth/me response shape (src/server/routes/auth.ts). `source:
 * "authentik"` is a legacy alias retained until v0.8.0 server-side; new
 * responses emit "forwardauth". `scopes` is api_key-caller-only —
 * forwardauth/local callers omit the field (this package's discoverScopes
 * relies on that).
 */
export interface AuthMeResponse {
	authenticated: boolean;
	user: {
		name: string;
		source: "forwardauth" | "authentik" | "api_key" | "local";
		provider?: string | null;
		id: string | null;
		role: "user" | "admin" | null;
		scopes?: string[];
		/** users.id for local/SSO callers; the key's owner for api_key callers; null otherwise. Absent on an older server. */
		userId?: string | null;
		/** A display label for the caller, never the stored "sso:provider:subject" username. Absent on an older server. */
		displayName?: string | null;
		/** True until the user replaces a password someone else chose; the server refuses other routes meanwhile. Absent on an older server. */
		mustChangePassword?: boolean;
		/** What the caller may do to team-owned things right now (admin or member); an owned key reports its owner's current role. Absent on an older server. */
		effectiveRole?: "admin" | "member";
	} | null;
	signOutUrl: string | null;
	disableAuth: boolean;
	allowSignup: boolean;
	/** The instance mode for an authenticated caller. Absent on an older server. */
	mode?: "solo" | "team";
	/** True when AGENTPULSE_MODE fixes the mode. Absent on an older server. */
	modeLockedByEnv?: boolean;
}

export interface SessionTemplate {
	id: string;
	projectId: string | null;
	overriddenFields: string[];
	name: string;
	description: string | null;
	agentType: LaunchableAgentType;
	cwd: string;
	baseInstructions: string;
	taskPrompt: string;
	model: string | null;
	approvalPolicy: ApprovalPolicy | null;
	sandboxMode: SandboxMode | null;
	env: Record<string, string>;
	tags: string[];
	isFavorite: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface SessionTemplateInput {
	name: string;
	description?: string | null;
	agentType: LaunchableAgentType;
	cwd: string;
	baseInstructions?: string;
	taskPrompt?: string;
	model?: string | null;
	approvalPolicy?: ApprovalPolicy | null;
	sandboxMode?: SandboxMode | null;
	env?: Record<string, string>;
	tags?: string[];
	isFavorite?: boolean;
}

// Discriminated union. `prelaunchActions` is invariably a single-element
// array today (one scaffold OR one clone, never chained); the array shape
// is kept for forward compatibility with future kinds.
export type PrelaunchAction =
	| {
			kind: "scaffold_workarea";
			path: string;
			gitInit?: boolean;
			seedClaudeMd?: { content: string; path: string; sha256: string };
	  }
	| {
			kind: "clone_repo";
			url: string;
			intoPath: string;
			branch?: string;
			depth?: number;
			timeoutSeconds?: number;
			seedClaudeMd?: { content: string; path: string; sha256: string };
	  };

export interface LaunchSpec {
	version: 1;
	launchCorrelationId: string;
	managedMode: "unmanaged_preview";
	agentType: LaunchableAgentType;
	launchMode?: LaunchMode;
	cwd: string;
	model: string | null;
	approvalPolicy: ApprovalPolicy | null;
	sandboxMode: SandboxMode | null;
	baseInstructions: string;
	taskPrompt: string;
	env: Record<string, string>;
	providerConfig: {
		command: string;
		cliArgs: string[];
		instructionsFile: "CLAUDE.md" | "AGENTS.md";
	};
	prelaunchActions?: PrelaunchAction[];
}

export interface ProviderLaunchGuidance {
	label: string;
	command: string;
	recommended: boolean;
	notes: string[];
}

export interface TemplateHostCompatibility {
	supervisorId: string;
	hostName: string;
	status: SupervisorStatus;
	platform: string;
	arch: string;
	ok: boolean;
	errors: string[];
	warnings: string[];
	executablePath: string | null;
}

export interface TemplatePreview {
	normalizedTemplate: SessionTemplateInput;
	launchSpec: LaunchSpec;
	guidance: {
		claudeCode: ProviderLaunchGuidance;
		codexCli: ProviderLaunchGuidance;
	};
	warnings: string[];
	hostCompatibility: TemplateHostCompatibility[];
	firstCapableHostId: string | null;
}

export interface SupervisorCapabilities {
	version: 1;
	agentTypes: LaunchableAgentType[];
	launchModes: LaunchMode[];
	os: "macos" | "linux" | "windows" | "unknown";
	terminalSupport: string[];
	features: string[];
	interactiveTerminalControl?: {
		available: boolean;
		reason: string | null;
	};
	executables?: {
		claude?: {
			available: boolean;
			command: string;
			resolvedPath: string | null;
			source: "auto" | "config";
			binaryVersion?: string | null;
		};
		codex?: {
			available: boolean;
			command: string;
			resolvedPath: string | null;
			source: "auto" | "config";
			binaryVersion?: string | null;
		};
	};
}

/** A host's offline outbox as it last reported it. Times are ISO; counts are 0 to 10,000,000. */
export interface SupervisorOutboxState {
	pending: number;
	oldestPendingAt: string | null;
	lastFlushAt: string | null;
	lastFlushDelivered: number;
	lastFlushLost: number;
}

export interface SupervisorRecord {
	id: string;
	hostName: string;
	platform: string;
	arch: string;
	version: string;
	capabilities: SupervisorCapabilities;
	trustedRoots: string[];
	status: SupervisorStatus;
	capabilitySchemaVersion: number;
	configSchemaVersion: number;
	lastHeartbeatAt: string;
	heartbeatLeaseExpiresAt: string;
	/** "invalid" when the supervisor last reported that the exclude file on its host has an error; null or absent otherwise (nothing to act on, or an older supervisor). */
	excludeRulesState?: "invalid" | null;
	/** What the host last said about its offline outbox; absent when it holds nothing to show (or an older supervisor). */
	outbox?: SupervisorOutboxState;
	/** The host's Codex rate-limit windows as it last reported them; absent when none known (AGEN-164). */
	codexRateLimits?: SupervisorRateLimits;
	enrollmentState?: "pending" | "active" | "revoked";
	createdAt: string;
	updatedAt: string;
	/** The caller who enrolled (or, for a pre-upgrade host, later rotated) this supervisor. Null if never attributed. */
	ownerUserId?: string | null;
}

export interface LaunchRequest {
	id: string;
	templateId: string | null;
	launchCorrelationId: string;
	agentType: LaunchableAgentType;
	cwd: string;
	baseInstructions: string;
	taskPrompt: string;
	model: string | null;
	approvalPolicy: ApprovalPolicy | null;
	sandboxMode: SandboxMode | null;
	requestedLaunchMode: LaunchMode;
	env: Record<string, string>;
	launchSpec: LaunchSpec;
	requestedBy: string | null;
	requestedSupervisorId: string | null;
	routingPolicy: LaunchRoutingPolicy | null;
	resolvedSupervisorId: string | null;
	routingDecision: Record<string, unknown> | null;
	claimedBySupervisorId: string | null;
	claimToken: string | null;
	status: LaunchRequestStatus;
	error: string | null;
	validationWarnings: string[];
	validationSummary: string | null;
	dispatchStartedAt: string | null;
	dispatchFinishedAt: string | null;
	awaitingSessionDeadlineAt: string | null;
	pid: number | null;
	providerLaunchMetadata: Record<string, unknown> | null;
	retryOfLaunchRequestId: string | null;
	metadata: Record<string, unknown> | null;
	desiredDisplayName: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface LaunchRequestInput {
	templateId?: string | null;
	requestedSupervisorId?: string | null;
	requestedLaunchMode?: LaunchMode;
	routingPolicy?: LaunchRoutingPolicy | null;
	template: SessionTemplateInput;
	launchSpec: LaunchSpec;
	metadata?: Record<string, unknown> | null;
	desiredDisplayName?: string | null;
}

export interface ControlAction {
	id: string;
	sessionId: string | null;
	launchRequestId: string | null;
	actionType: ControlActionType;
	requestedBy: string | null;
	status: ControlActionStatus;
	error: string | null;
	metadata: Record<string, unknown> | null;
	idempotencyKey: string | null;
	claimedBySupervisorId: string | null;
	finishedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

// ─── Operator inbox (discriminated union) ──────────────────────────────

export type InboxWorkItem =
	| {
			kind: "hitl";
			id: string;
			sessionId: string;
			sessionName: string | null;
			proposalId: string;
			decision: Extract<DecisionKind, "continue" | "ask">;
			prompt: string;
			/** SHA-256 of the prompt an approve would send; null when there is none. */
			promptHash: string | null;
			/** False when the request has no prompt to send: approving it is refused. */
			approvable: boolean;
			why: string | null;
			openedAt: string;
			severity: InboxSeverity;
	  }
	| {
			kind: "stuck";
			id: string;
			sessionId: string;
			sessionName: string | null;
			since: string;
			reason: string;
			evidence: string[];
			severity: InboxSeverity;
	  }
	| {
			kind: "risky";
			id: string;
			sessionId: string;
			sessionName: string | null;
			reason: string;
			evidence: string[];
			severity: InboxSeverity;
	  }
	| {
			kind: "failed_proposal";
			id: string;
			sessionId: string;
			sessionName: string | null;
			errorSubType: string | null;
			errorMessage: string | null;
			at: string;
			severity: InboxSeverity;
	  }
	| {
			kind: "action_launch";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "info";
			createdAt: string;
			projectId: string;
			projectName: string;
			template: SessionTemplateInput;
			launchSpec: LaunchSpec;
			requestedLaunchMode: LaunchMode;
			origin: AskThreadOrigin;
			parentSessionId: string | null;
			parentSessionName: string | null;
	  }
	| {
			kind: "action_add_project";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "info";
			createdAt: string;
			projectName: string;
			projectCwd: string;
			defaultAgentType: string | null;
			defaultModel: string | null;
			defaultLaunchMode: string | null;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_session_stop";
			id: string;
			sessionId: string;
			sessionName: string | null;
			severity: "high";
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_session_archive";
			id: string;
			sessionId: string;
			sessionName: string | null;
			severity: "normal";
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_session_delete";
			id: string;
			sessionId: string;
			sessionName: string | null;
			severity: "high";
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_edit_project";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "normal";
			projectId: string;
			projectName: string;
			fields: Record<string, unknown>;
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_delete_project";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "high";
			projectId: string;
			projectName: string;
			affectedTemplates: number;
			affectedSessions: number;
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_edit_template";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "normal";
			templateId: string;
			templateName: string;
			fields: Record<string, unknown>;
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_delete_template";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "high";
			templateId: string;
			templateName: string;
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_add_channel";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "info";
			channelKind: NotificationChannelKind;
			channelLabel: string;
			createdAt: string;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_create_alert_rule";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "info";
			createdAt: string;
			projectName: string;
			ruleType: string;
			thresholdMinutes: number | null;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_create_freeform_alert_rule";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "info";
			createdAt: string;
			projectName: string;
			condition: string;
			dailyTokenBudget: number;
			origin: AskThreadOrigin;
	  }
	| {
			kind: "action_bulk_session";
			id: string;
			sessionId: null;
			sessionName: null;
			severity: "high" | "normal";
			createdAt: string;
			action: SessionMutationKind;
			sessionCount: number;
			sessionNames: string[];
			hasMore: boolean;
			exclusionCount: number;
			origin: AskThreadOrigin;
	  };

export interface Inbox {
	items: InboxWorkItem[];
	total: number;
	byKind: Record<InboxWorkItem["kind"], number>;
	/** Set when the caller's view is empty by rule rather than by fact (a key with no owner in team mode). */
	notice?: string;
}

// ─── AI service response shapes (each has exactly one canonical owner
//     outside this package — direct type-import bar per client.ts's promote-to-
//     shared comment; vendored here for the same reason as the 43 above) ──

export type HealthState = "healthy" | "blocked" | "stuck" | "risky" | "complete_candidate";

export type HealthReasonCode =
	| "working"
	| "recently_active"
	| "idle_with_progress"
	| "hitl_pending_long"
	| "supervisor_offline"
	| "repeated_tool_failure"
	| "repeated_control_action_failure"
	| "consecutive_ai_errors"
	| "assistant_complete_hint"
	| "idle_after_plan_complete"
	| "no_signal";

export interface SessionIntelligence {
	health: HealthState;
	reasonCode: HealthReasonCode;
	explanation: string;
	confidence: number;
	evidence: string[];
	updatedAt: string;
}

export interface RepoDigestSession {
	sessionId: string;
	displayName: string | null;
	status: string;
	health: string | null;
	healthReason: string | null;
	lastActivityAt: string;
	totalToolUses: number;
}

export interface RepoDigest {
	repoKey: string;
	cwd: string | null;
	projectName: string;
	activeCount: number;
	blockedCount: number;
	stuckCount: number;
	completedToday: number;
	failedToday: number;
	topPlanCompletions: string[];
	notableFailures: Array<{ sessionId: string; message: string | null; at: string }>;
	sessions: RepoDigestSession[];
}

export interface Digest {
	generatedAt: string;
	windowStart: string;
	windowEnd: string;
	totals: {
		repos: number;
		sessions: number;
		active: number;
		blocked: number;
		stuck: number;
		completedToday: number;
	};
	repos: RepoDigest[];
}

export type HitlStatus =
	| "draft"
	| "awaiting_reply"
	| "applied"
	| "declined"
	| "timed_out"
	| "superseded";

export interface HitlRequestRecord {
	id: string;
	proposalId: string;
	sessionId: string;
	channelId: string | null;
	status: HitlStatus;
	replyKind: HitlReplyKind | null;
	replyText: string | null;
	expiresAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface RecommendedLaunch {
	agentType: LaunchableAgentType;
	model: string | null;
	launchMode: LaunchMode;
	suggestedSupervisorId: string | null;
	suggestedSupervisorHost: string | null;
	rationale: string[];
	warnings: string[];
	alternatives: Array<{
		agentType?: LaunchableAgentType;
		model?: string | null;
		launchMode?: LaunchMode;
		reason: string;
	}>;
	confidence: number;
}

export type SearchRowKind = "session" | "event";

export interface SearchHit {
	kind: SearchRowKind;
	sessionId: string;
	eventId: number | null;
	eventType: string | null;
	snippet: string;
	score: number;
	timestamp: string;
	sessionDisplayName: string | null;
	sessionCwd: string | null;
}

export interface SearchResult {
	hits: SearchHit[];
	total: number;
	backend: "sqlite-fts5" | "postgres-ilike" | "postgres-tsvector";
}

export type ActionRequestStatus =
	| "awaiting_reply"
	| "applying"
	| "applied"
	| "failed"
	| "declined"
	| "expired"
	| "superseded";

/**
 * Deliberate simplification (D3): `payload` is typed `Record<string,
 * unknown>` and `kind` is `string` rather than the full 186-line
 * discriminated ActionRequestPayload union (action-requests-types.ts). This
 * client never reads payload fields — its only use is the opaque
 * passthrough `{ actionRequest: ActionRequest | null }` from
 * decideActionRequest (client.ts).
 */
export interface ActionRequest {
	id: string;
	kind: string;
	status: ActionRequestStatus;
	failureReason: string | null;
	question: string;
	payload: Record<string, unknown>;
	origin: AskThreadOrigin;
	channelId: string | null;
	askThreadId: string | null;
	resolvedAt: string | null;
	resolvedBy: string | null;
	resultEventId: string | null;
	createdAt: string;
	updatedAt: string;
}

// ── Managed Codex approvals (AGEN-87) ──────────────────────────────────────
// Vendored from src/shared/codex-approvals.ts, the person-facing DTOs only
// (scripts/check-dto-field-parity.ts holds the field names equal). MCP can read
// these and decline; it never accepts, so the accept-only request shape isn't here.

export type CodexApprovalStatus = "pending" | "answered" | "closed";
export type CodexApprovalDecision = "accept" | "decline" | "cancel";
export type CodexApprovalRequestKind = "command" | "file_change" | "claude_tool";
// The closed sets this version knows (held equal to src/shared/codex-approvals.ts by
// src/shared/codex-approvals-mcp-parity.test.ts). A newer or older server can send a value
// outside them; the tools only pass these through and never branch on them, so an unknown
// value is shown, not thrown on.
export type CodexApprovalOutcome =
	| "sending_accept"
	| "sending_decline"
	| "approved_sent"
	| "declined"
	| "declined_stopped"
	| "expired"
	| "answer_lapsed"
	| "answer_withdrawn"
	| "revision_changed"
	| "may_have_run"
	| "turn_ended"
	| "turn_stopped"
	| "codex_shut_down"
	| "session_stopped"
	| "approved_then_stopped"
	| "decided_elsewhere";
export type CodexApprovalNotApprovableReason =
	| "redacted"
	| "invisible_chars"
	| "padded_text"
	| "lookalike_text"
	| "too_long"
	| "no_diff"
	| "no_command"
	| "no_cwd"
	| "write_stdin"
	| "network"
	| "grant_root"
	| "unknown_param"
	| "accept_not_offered"
	| "unknown_tool"
	| "requires_interaction"
	| "symlink_target"
	| "input_not_stable"
	| "agent_memory"
	| "path_not_absolute"
	| "agentpulse_files"
	| "custom_agent"
	| "nested_agent";

export interface CodexApprovalHost {
	state: "live" | "offline" | "gone";
	name: string | null;
}

export interface CodexApprovalViewer {
	canAccept: boolean;
}

export interface CodexApprovalPathPreview {
	path: string;
	kind: string;
}

export interface CodexApprovalPreview {
	cwd: string | null;
	commandHead?: string;
	lastLines?: string;
	lineCount?: number;
	charCount?: number;
	fileCount?: number;
	paths?: CodexApprovalPathPreview[];
	pathOutsideCwd: boolean;
	nonAscii: boolean;
	tool?: string;
	target?: string;
	fromSubagent?: boolean;
}

export interface CodexApprovalSummary {
	id: string;
	requestKind: CodexApprovalRequestKind;
	state: CodexApprovalStatus;
	outcome: CodexApprovalOutcome | null;
	decision: CodexApprovalDecision | null;
	answeredAt: string | null;
	revision: number;
	presentationHash: string;
	approvable: boolean;
	notApprovableReason: CodexApprovalNotApprovableReason | null;
	canCancel: boolean;
	createdAt: string;
	expiresAt: string;
	expiresInSeconds: number;
	preview: CodexApprovalPreview | null;
}

/**
 * The text of a message something other than AgentPulse sent a takeover fork (AGEN-117), as the server kept
 * it: redacted, or, if redaction changed anything, no text and `hidden` true; no text and `hidden` false means the host found no
 * line Claude tags as a peer's and the message was not captured. Owner or admin only.
 */
export interface ClaudePeerTurnNotice {
	text: string | null;
	hidden: boolean;
}

export interface CodexApprovalList {
	v: 1;
	approvals: CodexApprovalSummary[];
	host: CodexApprovalHost;
	viewer: CodexApprovalViewer;
	/** Optional and additive: absent unless a takeover fork was stopped for a message it was sent. */
	peerTurn?: ClaudePeerTurnNotice;
}

export interface CodexApprovalPresentationChange {
	path: string;
	kind: string;
	movePath: string | null;
	diff: string;
}

export interface CodexApprovalCommandPresentation {
	v: 1;
	requestKind: "command";
	command: string | null;
	cwd: string | null;
	reason: string | null;
	grantRoot: string | null;
	blockedPath?: string | null;
	fromSubagent?: boolean;
}

export interface CodexApprovalMcpSlot {
	server: string;
	tool: string;
	rawToolName: string;
}

export interface CodexApprovalAgentSlot {
	subagentType: string;
	prompt: string;
	builtIn: boolean;
}

export interface CodexApprovalClaudeToolPresentation {
	v: 1;
	requestKind: "claude_tool";
	tool: string;
	target: string | null;
	cwd: string | null;
	reason: string | null;
	grantRoot: string | null;
	mcp?: CodexApprovalMcpSlot;
	agent?: CodexApprovalAgentSlot;
	fromSubagent?: boolean;
}

export interface CodexApprovalFileChangePresentation {
	v: 1;
	requestKind: "file_change";
	changes: CodexApprovalPresentationChange[];
	cwd: string | null;
	reason: string | null;
	grantRoot: string | null;
	fromSubagent?: boolean;
}

export type CodexApprovalPresentation =
	| CodexApprovalCommandPresentation
	| CodexApprovalFileChangePresentation
	| CodexApprovalClaudeToolPresentation;

export interface CodexApprovalDetail {
	v: 1;
	approval: CodexApprovalSummary;
	presentation: CodexApprovalPresentation | null;
	/**
	 * File changes only, one entry per `presentation.changes` entry in the same order: true when that
	 * file (or where it moves to) is outside the working directory. Absent from an older server:
	 * read it as "can't tell", never as "inside".
	 */
	outsideCwd?: boolean[];
	touchesAgentConfig?: boolean;
	reasonText: string | null;
}

export interface CodexApprovalDecisionResponse {
	v: 1;
	approval: CodexApprovalSummary;
}

// ---- Fork follow-ups (AGEN-119..123), vendored by Track 0 so no later track edits this file ----

/** A call row's outcome on a continued Claude Code session. An unknown value is shown, not thrown on. */
export type ForkCallOutcome =
	| "approved"
	| "unasked"
	| "failed"
	| "declined"
	| "refused"
	| "elsewhere"
	| "local_decline"
	| "no_result"
	| "stopped";

/** The options a person can turn on when continuing a Claude Code session. */
export interface ForkOptionsRequest {
	mcp?: boolean;
	subagents?: boolean;
}

/** What the host applied for a continued session. */
export interface AppliedForkOptions {
	mcpServers: { name: string; digest: string }[];
	subagents: boolean;
	claudeVersion: string;
}

/** Refusals `POST /sessions/:id/interrupt` adds (AGEN-119). */
export type StopTurnRefusalCode = "interrupt_not_supported" | "no_turn_running" | "rate_limited";

/** One fork tool call's stored detail (AGEN-123). Signed-in owner or admin only; no MCP tool reads it. */
export interface ForkToolCallDto {
	toolUseId: string;
	tool: string;
	outcome: string;
	fromSubagent: boolean;
	input: string | null;
	inputTruncated: boolean;
	output: string | null;
	outputTruncated: boolean;
	redacted: boolean;
	createdAt: string;
}

/** The index view of a stored call: the same without `input` and `output` (the keys are absent). */
export type ForkToolCallIndexEntry = Omit<ForkToolCallDto, "input" | "output">;

// --- Update status (AGEN-155) ---------------------------------------------------------------
// Vendored from src/shared/update-status.ts (this package can't import it); src/shared/update-status-mcp-parity.test.ts holds the two together.

export type UpdateStateName =
	| "disabled"
	| "unverified"
	| "current_pulled"
	| "below_minimum"
	| "security"
	| "available"
	| "current";

/** The states that mean the server needs attention now. */
export const RED_UPDATE_STATES = ["security", "current_pulled", "below_minimum"] as const;

export type UpdateInstallKind = "local" | "kubernetes" | "container" | "source";

/** How the last check ended; `older` and `replayed` mean "valid, but nothing newer than what the server holds". */
export type UpdateCheckResult =
	| "ok"
	| "unreachable"
	/** No signed release information exists yet (the feed answered 404, or this build ships no release keys). Quiet by design. */
	| "not_published"
	| "too_large"
	| "bad_envelope"
	| "unknown_key"
	| "revoked_key"
	| "bad_signature"
	| "replayed"
	| "older"
	| "future"
	| "bad_payload";

export interface UpdateLocalApplyStatus {
	auto: boolean;
	lastOutcome?: string;
	lastTarget?: string;
	at?: string;
	waitingSince?: string;
	backoffUntil?: string;
}

export interface UpdateStatus {
	current: string;
	latest: string | null;
	/** Open on the wire: a newer server may say a name this copy doesn't know. */
	state: UpdateStateName;
	stale: boolean;
	severity: "normal" | "security" | null;
	checkedAt: string | null;
	/** The fields from here on go to a manage key or an admin only: a caller without that gets the six above and no more. */
	lastResult?: UpdateCheckResult | null;
	manifestIssuedAt?: string | null;
	installKind?: UpdateInstallKind;
	track?: "release" | "ref" | null;
	localApply?: UpdateLocalApplyStatus | null;
}

/** What `get_update_status` answers on a server that predates the update check. */
export interface UnknownUpdateStatus {
	state: "unknown";
}

// --- Analysis reports (AGEN-165): metadata only; the report text never reaches a key. Held equal to
// src/shared/analysis-report.ts by src/shared/analysis-report-mcp-parity.test.ts. ---
export const ANALYSIS_RUN_STATUSES = [
	"queued",
	"running",
	"succeeded",
	"failed",
	"cancelled",
] as const;
export type AnalysisRunStatus = (typeof ANALYSIS_RUN_STATUSES)[number];
export const ANALYSIS_SESSION_EXCLUSIONS = [
	"consent_missing",
	"not_readable",
	"deleted",
	"no_events",
] as const;
export type AnalysisSessionExclusion = (typeof ANALYSIS_SESSION_EXCLUSIONS)[number];
/** `last_error_code` values of a run, plus the routes' refusal codes. */
export const ANALYSIS_ERROR_CODES = [
	"ai_inactive",
	"analysis_disabled",
	"no_provider",
	"no_sessions",
	"spend_cap_reached",
	"analysis_spend_share_reached",
	"provider_auth",
	"provider_rate_limit",
	"provider_timeout",
	"provider_refused",
	"provider_error",
	"output_truncated",
	"parse_failed",
	"interrupted",
	"internal_error",
	"not_authorized",
	"consent_missing",
	"consent_withdrawn",
] as const;
export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];
export const ANALYSIS_PURGE_REASONS = [
	"consent_withdrawn",
	"consent_missing",
	"retention",
] as const;
export type AnalysisPurgeReason = (typeof ANALYSIS_PURGE_REASONS)[number];

export interface AnalysisRunListItem {
	kind: "run";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	completedAt: string | null;
	requestedByUserId: string | null;
	mine: boolean;
	timeFrom: string;
	timeTo: string;
	errorCode: string | null;
	sessionCount: number;
	runKind?: "report" | "worklog";
	worklogDate?: string | null;
	noSessions?: boolean;
}

export interface AnalysisRunTombstone {
	kind: "tombstone";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	completedAt: string | null;
	mine: boolean;
	state: "hidden" | "purged";
	purgedReason: string | null;
}

export type AnalysisRunListEntry = AnalysisRunListItem | AnalysisRunTombstone;

export interface AnalysisRunMeta {
	kind: "meta";
	id: string;
	status: AnalysisRunStatus;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	timeFrom: string;
	timeTo: string;
	errorCode: string | null;
	costCents: number | null;
	runKind?: "report" | "worklog";
	worklogDate?: string | null;
	noSessions?: boolean;
	sessions: Array<{
		sessionId: string;
		included: boolean | null;
		exclusion: AnalysisSessionExclusion | null;
		keyEventsUsed: number | null;
		actionsUsed: number | null;
	}>;
}

export type GetAnalysisRunResult = AnalysisRunMeta | AnalysisRunTombstone;
