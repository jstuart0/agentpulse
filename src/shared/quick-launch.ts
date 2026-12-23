/**
 * The request shapes and decisions behind the dashboard's "New session" dialog (AGEN-162).
 *
 * Pure: no React, no fetch, no storage of its own (storage is passed in). A server test drives the exact
 * bodies the dialog sends, so what the dialog posts can't drift from what the server accepts.
 *
 * The privilege values here are a client default, not a boundary: any `manage` caller can post any value
 * the mapping (`launch-privileges.ts`) accepts. The server's mapping and the supervisor's enforcement are
 * the boundary.
 */
import type {
	ApprovalPolicy,
	LaunchMode,
	LaunchSpec,
	LaunchableAgentType,
	SandboxMode,
	TemplatePreview,
} from "./types.js";

export const QUICK_LAUNCH_TEMPLATE_NAME = "Quick start";
export const SESSION_NAME_MAX_CHARS = 120;
export const PROMPT_MAX_CHARS = 12000;
export const PENDING_TTL_MS = 60 * 60 * 1000;
export const PENDING_KEY_PREFIX = "agentpulse.quickLaunch.pending.";
export const RECENT_DIRECTORIES_MAX = 10;
export const RECENT_LAUNCHES_MAX = 5;
export const EMPTY_PROMPT_HELP = "Leave empty to start with 'Continue working on this project.'";

/** Privileges the dialog starts with. `null` is "Agent default" (the agent's own setting, sent as null, never "default"). */
export const QUICK_LAUNCH_PRIVILEGE_DEFAULTS: Record<
	LaunchableAgentType,
	{ approvalPolicy: ApprovalPolicy | null; sandboxMode: SandboxMode | null }
> = {
	claude_code: { approvalPolicy: "untrusted", sandboxMode: null },
	codex_cli: { approvalPolicy: "untrusted", sandboxMode: "workspace-write" },
};

/** What the dialog offers; `null` is "Agent default". Never `danger-full-access`. */
export const APPROVAL_CHOICES: readonly (ApprovalPolicy | null)[] = ["untrusted", null];
export const CODEX_SANDBOX_CHOICES: readonly (SandboxMode | null)[] = [
	"workspace-write",
	"read-only",
	null,
];

export const QUICK_LAUNCH_MODES: Record<LaunchableAgentType, readonly LaunchMode[]> = {
	claude_code: ["headless", "interactive_terminal"],
	codex_cli: ["managed_codex"],
};

export function defaultQuickLaunchMode(agentType: LaunchableAgentType): LaunchMode {
	return QUICK_LAUNCH_MODES[agentType][0] as LaunchMode;
}

export interface QuickLaunchForm {
	agentType: LaunchableAgentType;
	hostId: string;
	cwd: string;
	prompt: string;
	sessionName: string;
	launchMode: LaunchMode;
	approvalPolicy: ApprovalPolicy | null;
	sandboxMode: SandboxMode | null;
}

export function defaultQuickLaunchForm(agentType: LaunchableAgentType = "claude_code") {
	return {
		agentType,
		hostId: "",
		cwd: "",
		prompt: "",
		sessionName: "",
		launchMode: defaultQuickLaunchMode(agentType),
		...QUICK_LAUNCH_PRIVILEGE_DEFAULTS[agentType],
	} satisfies QuickLaunchForm;
}

function templateOf(form: QuickLaunchForm) {
	return {
		name: QUICK_LAUNCH_TEMPLATE_NAME,
		agentType: form.agentType,
		cwd: form.cwd.trim(),
		baseInstructions: "",
		taskPrompt: form.prompt.trim(),
		model: null,
		approvalPolicy: form.approvalPolicy,
		sandboxMode: form.sandboxMode,
		env: {} as Record<string, string>,
		tags: [] as string[],
		isFavorite: false,
	};
}

/** Body of `POST /templates/preview`. */
export function buildQuickPreviewBody(form: QuickLaunchForm) {
	return {
		...templateOf(form),
		launchMode: form.launchMode,
		requestedSupervisorId: form.hostId || null,
		routingPolicy: "manual_target" as const,
	};
}

export interface QuickLaunchBody {
	requestedSupervisorId: string | null;
	routingPolicy: "manual_target";
	requestedLaunchMode: LaunchMode;
	template: ReturnType<typeof templateOf>;
	launchSpec: LaunchSpec;
	desiredDisplayName: string | null;
	metadata: { clientRequestId: string };
}

/**
 * Body of `POST /launches`: no env, no prelaunch actions of the dialog's own, and the spec exactly as the
 * server's preview built it (the server mints its own correlation id on create).
 */
export function buildQuickLaunchBody(
	form: QuickLaunchForm,
	previewSpec: LaunchSpec,
	clientRequestId: string,
): QuickLaunchBody {
	const name = form.sessionName.trim().slice(0, SESSION_NAME_MAX_CHARS);
	return {
		requestedSupervisorId: form.hostId || null,
		routingPolicy: "manual_target",
		requestedLaunchMode: form.launchMode,
		template: templateOf(form),
		launchSpec: { ...previewSpec, launchMode: form.launchMode },
		desiredDisplayName: name || null,
		metadata: { clientRequestId },
	};
}

/** The form a stored request body came from (a pending attempt restored after a reload). Inverse of `buildQuickLaunchBody`. */
export function formFromBody(body: QuickLaunchBody): QuickLaunchForm {
	const t = body.template;
	return {
		agentType: t.agentType,
		hostId: body.requestedSupervisorId ?? "",
		cwd: t.cwd,
		prompt: t.taskPrompt,
		sessionName: body.desiredDisplayName ?? "",
		launchMode: body.requestedLaunchMode,
		approvalPolicy: t.approvalPolicy ?? null,
		sandboxMode: t.sandboxMode ?? null,
	};
}

/**
 * Warnings the server's preview gives for the Templates page that mean nothing in the quick start, where the
 * template is a fixed shape: it has no base instructions, may have no prompt, never names a model, and the
 * headless line restates what "Restricted run" already says.
 */
export const QUICK_LAUNCH_SUPPRESSED_WARNINGS: readonly string[] = [
	"Base instructions are empty.",
	"Task prompt is empty.",
	"No explicit model selected. The provider default will be used.",
	"No explicit sandbox mode: Claude Code will use its own default (no flag is added).",
	"No explicit sandbox mode: Codex will use its own default (no flag is added).",
	"No explicit approval policy: Claude Code will use its own default (no flag is added).",
	"No explicit approval policy: Codex will use its own default (no flag is added).",
	"No explicit approval policy and sandbox mode: Claude Code will use its own default (no flag is added).",
	"No explicit approval policy and sandbox mode: Codex will use its own default (no flag is added).",
	"A headless Claude launch has nobody to approve tool calls, so with permission mode 'default' anything that needs permission is denied.",
];

/** Warnings that only describe how the launch behaves: shown as plain notes, not as something to act on. */
export const QUICK_LAUNCH_INFO_WARNINGS: readonly string[] = [
	"Headless launches stream visible Claude output back into AgentPulse and exit when the task completes.",
	"Interactive launches open on the selected host's terminal, not inside AgentPulse.",
];

// ---------------------------------------------------------------------------------------------------
// The idempotency key's content

/**
 * The server's fingerprint fields (`requestFingerprint` in `launch-validator.ts`), top level and template.
 * The spec is listed field by field, so the preview's own per-request id is never part of it.
 */
export const FINGERPRINT_FIELDS = {
	top: [
		"templateId",
		"requestedSupervisorId",
		"routingPolicy",
		"mode",
		"desiredDisplayName",
		"template",
		"spec",
	],
	template: [
		"agentType",
		"cwd",
		"baseInstructions",
		"taskPrompt",
		"model",
		"approvalPolicy",
		"sandboxMode",
		"env",
	],
	spec: [
		"version",
		"managedMode",
		"agentType",
		"launchMode",
		"cwd",
		"model",
		"approvalPolicy",
		"sandboxMode",
		"baseInstructions",
		"taskPrompt",
		"env",
		"providerConfig",
		"prelaunchActions",
	],
} as const;

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : 1));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

function pick(source: object, keys: readonly string[]) {
	const out: Record<string, unknown> = {};
	for (const key of keys) out[key] = (source as Record<string, unknown>)[key];
	return out;
}

/** What makes two creates "the same request". The id lives as long as this string is unchanged. */
export function fingerprintContent(body: QuickLaunchBody): string {
	return stableJson({
		templateId: null,
		requestedSupervisorId: body.requestedSupervisorId,
		routingPolicy: body.routingPolicy,
		mode: body.requestedLaunchMode,
		desiredDisplayName: body.desiredDisplayName,
		template: pick(body.template, FINGERPRINT_FIELDS.template),
		spec: pick(body.launchSpec, FINGERPRINT_FIELDS.spec),
	});
}

export function newQuickLaunchId(): string {
	return `quick-${crypto.randomUUID()}`;
}

// ---------------------------------------------------------------------------------------------------
// Outcome of a create

export type CreateOutcome =
	| "stored_openable"
	| "stored_rejected"
	| "nothing_stored"
	| "maybe_stored";

/**
 * Stored: a 2xx answer (openable unless the launch was rejected). Nothing stored: a 4xx answer from the
 * server (the create ran and refused before any insert, or the first launch under this id differs).
 * Anything else (a thrown fetch, an auth bounce, an unreadable body, a 5xx) may have stored one.
 */
export function classifyCreateOutcome(
	outcome: { result: { launchRequest?: { status?: string } | null } } | { error: unknown },
): CreateOutcome {
	if ("result" in outcome) {
		return outcome.result?.launchRequest?.status === "rejected"
			? "stored_rejected"
			: "stored_openable";
	}
	const error = outcome.error as { name?: unknown; status?: unknown } | null;
	if (
		error &&
		typeof error === "object" &&
		error.name === "ApiError" &&
		typeof error.status === "number" &&
		error.status >= 400 &&
		error.status < 500
	) {
		return "nothing_stored";
	}
	return "maybe_stored";
}

/** Does this preview describe what the form says now? A second line behind request ordering. */
export function previewMatchesForm(
	preview: Pick<TemplatePreview, "normalizedTemplate" | "launchSpec">,
	form: QuickLaunchForm,
): boolean {
	const t = preview.normalizedTemplate;
	const wanted = templateOf(form);
	return (
		t.agentType === wanted.agentType &&
		t.cwd === wanted.cwd &&
		(t.taskPrompt ?? "") === wanted.taskPrompt &&
		(t.approvalPolicy ?? null) === wanted.approvalPolicy &&
		(t.sandboxMode ?? null) === wanted.sandboxMode &&
		preview.launchSpec.launchMode === form.launchMode
	);
}

// ---------------------------------------------------------------------------------------------------
// A pending attempt (survives the reload a failed fetch can cause)

export interface PendingAttempt {
	content: string;
	id: string;
	body: QuickLaunchBody;
	savedAt: number;
}

export interface PendingStorage {
	readonly length: number;
	key(index: number): string | null;
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export function quickLaunchKey(viewer: string): string {
	return `${PENDING_KEY_PREFIX}${viewer}`;
}

function parsePending(raw: string | null): PendingAttempt | null {
	if (raw === null) return null;
	try {
		const v = JSON.parse(raw) as Partial<PendingAttempt> | null;
		if (
			!v ||
			typeof v.content !== "string" ||
			typeof v.id !== "string" ||
			typeof v.savedAt !== "number" ||
			!Number.isFinite(v.savedAt) ||
			!v.body ||
			typeof v.body !== "object"
		) {
			return null;
		}
		return { content: v.content, id: v.id, body: v.body, savedAt: v.savedAt };
	} catch {
		return null;
	}
}

/**
 * This viewer's pending attempt, if it is under an hour old. An expired entry, an unreadable one and every
 * other viewer's entry are removed on the way.
 */
export function readPending(
	storage: PendingStorage,
	viewer: string,
	now: number,
): PendingAttempt | null {
	// Browser storage can throw (private mode, a full quota, a policy): an unreadable store holds nothing.
	try {
		return readPendingUnchecked(storage, viewer, now);
	} catch {
		return null;
	}
}

function readPendingUnchecked(
	storage: PendingStorage,
	viewer: string,
	now: number,
): PendingAttempt | null {
	const own = quickLaunchKey(viewer);
	const keys: string[] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (key?.startsWith(PENDING_KEY_PREFIX)) keys.push(key);
	}
	let found: PendingAttempt | null = null;
	for (const key of keys) {
		if (key !== own) {
			storage.removeItem(key);
			continue;
		}
		const entry = parsePending(storage.getItem(key));
		if (entry && now - entry.savedAt < PENDING_TTL_MS && entry.savedAt <= now + 60_000)
			found = entry;
		else storage.removeItem(key);
	}
	return found;
}

/** Keeps the attempt for a reload. False when the browser wouldn't take it (the caller then says so). */
export function writePending(
	storage: PendingStorage,
	viewer: string,
	attempt: PendingAttempt,
): boolean {
	try {
		storage.setItem(quickLaunchKey(viewer), JSON.stringify(attempt));
		return true;
	} catch {
		return false;
	}
}

export function clearPending(storage: PendingStorage, viewer: string): void {
	try {
		storage.removeItem(quickLaunchKey(viewer));
	} catch {
		// nothing was stored that we could remove
	}
}

/** Sign-out: every viewer's pending attempt. */
export function purgeAllPending(storage: PendingStorage): void {
	try {
		const keys: string[] = [];
		for (let i = 0; i < storage.length; i++) {
			const key = storage.key(i);
			if (key?.startsWith(PENDING_KEY_PREFIX)) keys.push(key);
		}
		for (const key of keys) storage.removeItem(key);
	} catch {
		// an unusable store holds nothing to purge
	}
}

// ---------------------------------------------------------------------------------------------------
// Privilege wording

export const CLAUDE_NO_SANDBOX_LINE =
	"No sandbox: Claude Code has none, so whatever is allowed runs with your user's permissions.";
export const CLAUDE_RESTRICTED_LINE =
	"Restricted run: anything your Claude or project settings don't already allow is refused (nobody can approve it)";
export const CLAUDE_TERMINAL_ASKS_LINE = "Asks in the host's terminal before edits and commands";
export const CLAUDE_OWN_SETTINGS_LINE =
	"Your Claude settings decide: edits and commands they allow run without asking";
export const CODEX_ASKS_INSIDE_LINE =
	"Asks before running commands; file changes stay inside the directory";
export const CODEX_ASKS_READ_ONLY_LINE = "Asks before running commands; can't change files";
export const CODEX_ASKS_LINE = "Asks before running commands";
export const CODEX_OWN_APPROVAL_LINE = "Approval: the agent's own setting on the host";
export const CODEX_OWN_SANDBOX_LINE = "Sandbox: the agent's own setting on the host";
export const CODEX_INSIDE_LINE = "File changes stay inside the directory";
export const CODEX_READ_ONLY_LINE = "Can't change files";

export interface PrivilegeLines {
	approval: string;
	sandbox: string | null;
}

/** The words for what the chosen values mean for this agent and mode. Claude never gets a "read-only" claim. */
export function privilegeLabel(
	agentType: LaunchableAgentType,
	mode: LaunchMode,
	approvalPolicy: ApprovalPolicy | null,
	sandboxMode: SandboxMode | null,
): PrivilegeLines {
	if (agentType === "claude_code") {
		let approval: string;
		if (approvalPolicy === null) approval = CLAUDE_OWN_SETTINGS_LINE;
		else if (approvalPolicy === "untrusted") {
			approval = mode === "headless" ? CLAUDE_RESTRICTED_LINE : CLAUDE_TERMINAL_ASKS_LINE;
		} else approval = `Approval policy: ${approvalPolicy}`;
		return { approval, sandbox: CLAUDE_NO_SANDBOX_LINE };
	}
	if (approvalPolicy === "untrusted") {
		if (sandboxMode === "workspace-write")
			return { approval: CODEX_ASKS_INSIDE_LINE, sandbox: null };
		if (sandboxMode === "read-only") return { approval: CODEX_ASKS_READ_ONLY_LINE, sandbox: null };
		return {
			approval: CODEX_ASKS_LINE,
			sandbox: sandboxMode === null ? CODEX_OWN_SANDBOX_LINE : `Sandbox: ${sandboxMode}`,
		};
	}
	const approval =
		approvalPolicy === null ? CODEX_OWN_APPROVAL_LINE : `Approval policy: ${approvalPolicy}`;
	let sandbox: string;
	if (sandboxMode === "workspace-write") sandbox = CODEX_INSIDE_LINE;
	else if (sandboxMode === "read-only") sandbox = CODEX_READ_ONLY_LINE;
	else if (sandboxMode === null) sandbox = CODEX_OWN_SANDBOX_LINE;
	else sandbox = `Sandbox: ${sandboxMode}`;
	return { approval, sandbox };
}

// ---------------------------------------------------------------------------------------------------
// Host choice

export type InstanceModeForLaunch = "solo" | "team" | "unknown";

export interface LaunchHost {
	id: string;
	hostName: string;
	status: string;
	ownerUserId?: string | null;
}

export function isLiveHost(host: Pick<LaunchHost, "status">): boolean {
	return host.status === "connected";
}

/** Live hosts in the order the dialog offers them: in team mode the viewer's own first, then by label. */
export function orderHosts<T extends LaunchHost>(
	hosts: readonly T[],
	selfId: string | null,
	mode: InstanceModeForLaunch,
	labelOf: (host: T) => string = (host) => host.hostName,
): T[] {
	const ownFirst = mode !== "solo";
	return [...hosts].sort((a, b) => {
		if (ownFirst && selfId) {
			const aOwn = a.ownerUserId === selfId ? 0 : 1;
			const bOwn = b.ownerUserId === selfId ? 0 : 1;
			if (aOwn !== bOwn) return aOwn - bOwn;
		}
		return labelOf(a).localeCompare(labelOf(b));
	});
}

/**
 * The host the dialog starts on. In team mode (and while the mode is unknown) the viewer's own hosts come
 * first; then by label. A remembered host is used only while it's live.
 */
export function defaultHostId<T extends LaunchHost>(
	supervisors: readonly T[],
	selfId: string | null,
	mode: InstanceModeForLaunch,
	remembered?: string | null,
	labelOf: (host: T) => string = (host) => host.hostName,
): { id: string | null; reason?: string } {
	const live = supervisors.filter(isLiveHost);
	const ordered = orderHosts(live, selfId, mode, labelOf);
	const fallback = ordered[0] ?? null;
	if (remembered) {
		const kept = live.find((host) => host.id === remembered);
		if (kept) return { id: kept.id };
		const gone = supervisors.find((host) => host.id === remembered);
		if (fallback) {
			const was = gone ? labelOf(gone) : "The host you used last time";
			return {
				id: fallback.id,
				reason: `${was} isn't connected now, so ${labelOf(fallback)} was chosen.`,
			};
		}
		return { id: null };
	}
	return { id: fallback?.id ?? null };
}

/** True only when a host request succeeded and lists a live host. A failed request is no offer. */
export function firstRunLaunchOffer(
	result: { supervisors: readonly Pick<LaunchHost, "status">[] } | { error: unknown },
): boolean {
	if ("error" in result) return false;
	return result.supervisors.some(isLiveHost);
}

// ---------------------------------------------------------------------------------------------------
// Directory suggestions

export interface DirectorySuggestion {
	value: string;
	label: string;
}

const UNSAFE_PATH_CHARS = /[\p{Cc}\p{Cf}]/u;

/**
 * Suggestions for the directory box: projects, then the host's trusted roots, then recent session
 * directories on that host. A path with a control, bidi or format character is left out, not stripped: a
 * stripped path is a different path.
 */
export function directorySuggestions(
	projects: readonly { name: string; cwd?: string | null }[],
	host: { label: string; hostName: string; trustedRoots: readonly string[] } | null,
	sessions: readonly { cwd?: string | null; machine?: string | null }[],
): DirectorySuggestion[] {
	const out: DirectorySuggestion[] = [];
	const seen = new Set<string>();
	const add = (value: string | null | undefined, label: string) => {
		if (!value || UNSAFE_PATH_CHARS.test(value) || seen.has(value)) return false;
		seen.add(value);
		out.push({ value, label });
		return true;
	};
	for (const project of projects) add(project.cwd, `Project: ${project.name}`);
	if (host) {
		for (const root of host.trustedRoots) add(root, `Trusted root on ${host.label}`);
		let recent = 0;
		for (const session of sessions) {
			if (recent >= RECENT_DIRECTORIES_MAX) break;
			if (session.machine !== host.hostName) continue;
			if (add(session.cwd, `Recent on ${host.label}`)) recent++;
		}
	}
	return out;
}
