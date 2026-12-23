import { AGENT_METADATA, LAUNCHABLE_AGENT_TYPES } from "../../shared/constants.js";
import { privilegeCliArgs } from "../../shared/launch-privileges.js";
import type {
	LaunchMode,
	LaunchSpec,
	LaunchableAgentType,
	PrelaunchAction,
	SessionTemplateInput,
	SupervisorRecord,
	TemplateHostCompatibility,
} from "../../shared/types.js";
import {
	differsFromRootOnlyByCase,
	hostPathFamily,
	isFullHostPath,
	isWithinRoots,
	notFullPathMessage,
} from "./host-paths.js";

/** The supervisor feature that says it applies approvalPolicy / sandboxMode. */
export const ENFORCES_LAUNCH_PRIVILEGES = "enforces_launch_privileges";

// Shared with template-preview.ts (which imports this) so both provider
// command lookups can't drift.
export const PROVIDER_COMMAND: Record<LaunchableAgentType, string> = {
	claude_code: "claude",
	codex_cli: "codex",
};

export const OUTSIDE_TRUSTED_ROOTS = "Working directory is outside the supervisor's trusted roots.";
export const MATCH_CAPITALISATION = "Match the trusted folder's capitalisation exactly.";

/** Is `cwd` under one of `roots`, judged by the rules of the machine they're on. The platform is never defaulted to this server's own. */
export function isWithinTrustedRoot(cwd: string, roots: string[], platform: string) {
	return isWithinRoots(platform, cwd, roots);
}

export function validateAgainstSupervisor(
	template: SessionTemplateInput,
	supervisor: SupervisorRecord,
	requestedLaunchMode: LaunchMode,
) {
	const warnings: string[] = [];
	const errors: string[] = [];

	// F66: defense-in-depth. The five claude/codex-literal branches below
	// only ever check "is this claude_code" / "is this codex_cli" — an
	// observe-only agentType reaching this function via an unsafe cast (a
	// Pattern A' guard failure elsewhere, or a malformed wire payload)
	// satisfies neither branch, so neither per-agent executable check
	// fires. The remaining `agentTypes.includes` gate below is typed
	// LaunchableAgentType[] but isn't runtime-validated, so a corrupted
	// SupervisorRecord could still bypass it. Reject explicitly, first,
	// independent of what the supervisor claims to support.
	if (!(LAUNCHABLE_AGENT_TYPES as readonly string[]).includes(template.agentType)) {
		errors.push(
			`${template.agentType} cannot be launched — AgentPulse can only launch ${LAUNCHABLE_AGENT_TYPES.join(" or ")}.`,
		);
		return { warnings, errors };
	}
	if (!supervisor.capabilities.agentTypes.includes(template.agentType)) {
		errors.push(`${supervisor.hostName} does not advertise support for ${template.agentType}.`);
	}
	if (!supervisor.capabilities.launchModes.includes(requestedLaunchMode)) {
		errors.push(`${supervisor.hostName} does not support ${requestedLaunchMode} launch mode.`);
	}
	if (
		template.agentType === "claude_code" &&
		!supervisor.capabilities.executables?.claude?.available
	) {
		errors.push(
			`${supervisor.hostName} cannot launch Claude Code because the claude executable is not configured or not on PATH.`,
		);
	}
	if (
		template.agentType === "codex_cli" &&
		!supervisor.capabilities.executables?.codex?.available
	) {
		errors.push(
			`${supervisor.hostName} cannot launch Codex because the codex executable is not configured or not on PATH.`,
		);
	}
	if (
		(template.approvalPolicy != null || template.sandboxMode != null) &&
		!(supervisor.capabilities.features ?? []).includes(ENFORCES_LAUNCH_PRIVILEGES)
	) {
		errors.push(
			`${supervisor.hostName} is running an older supervisor that doesn't apply approval policy or sandbox mode, so this launch would run without them. Update the supervisor on that host, or clear both settings.`,
		);
	}
	const pathFamily = hostPathFamily(supervisor.platform);
	if (typeof pathFamily === "object") {
		errors.push(pathFamily.refused);
	} else if (!isFullHostPath(pathFamily, template.cwd)) {
		errors.push(notFullPathMessage(pathFamily, supervisor.hostName, template.cwd));
	} else if (!isWithinTrustedRoot(template.cwd, supervisor.trustedRoots, supervisor.platform)) {
		errors.push(
			differsFromRootOnlyByCase(supervisor.platform, template.cwd, supervisor.trustedRoots)
				? `${OUTSIDE_TRUSTED_ROOTS} ${MATCH_CAPITALISATION}`
				: OUTSIDE_TRUSTED_ROOTS,
		);
	}
	if (!template.model) {
		warnings.push("No explicit model selected. The provider default will be used.");
	}
	if (
		requestedLaunchMode === "interactive_terminal" &&
		supervisor.capabilities.terminalSupport.length === 0
	) {
		errors.push(
			`${supervisor.hostName} does not advertise terminal support for interactive launches.`,
		);
	}
	if (requestedLaunchMode === "headless" && template.agentType !== "claude_code") {
		errors.push("Headless launch mode currently applies to Claude Code only.");
	}
	if (requestedLaunchMode === "managed_codex" && template.agentType !== "codex_cli") {
		errors.push("managed_codex launch mode only applies to Codex CLI templates.");
	}
	if (requestedLaunchMode === "interactive_terminal" && template.agentType === "claude_code") {
		warnings.push(
			"Interactive launches open on the selected host's terminal, not inside AgentPulse.",
		);
		if (!supervisor.capabilities.interactiveTerminalControl?.available) {
			warnings.push(
				supervisor.capabilities.interactiveTerminalControl?.reason ||
					"AgentPulse cannot yet hand prompts back into the live terminal on this host.",
			);
		}
	}
	if (
		requestedLaunchMode === "headless" &&
		template.agentType === "claude_code" &&
		template.approvalPolicy != null &&
		template.approvalPolicy !== "default"
	) {
		warnings.push(
			"A headless Claude launch has nobody to approve tool calls, so with permission mode 'default' anything that needs permission is denied.",
		);
	}
	if (requestedLaunchMode === "headless") {
		warnings.push(
			"Headless launches stream visible Claude output back into AgentPulse and exit when the task completes.",
		);
	}

	return { warnings, errors };
}

/**
 * Determine whether `supervisor` advertises the capability flags required
 * by the supplied prelaunch actions. Returns the list of missing flags so
 * callers can surface a precise error per bob's §10.2.
 */
export function supervisorSupportsPrelaunch(
	supervisor: SupervisorRecord,
	actions: PrelaunchAction[] | undefined,
): { ok: boolean; missing: string[] } {
	if (!actions || actions.length === 0) return { ok: true, missing: [] };
	const features = supervisor.capabilities.features ?? [];
	const missing: string[] = [];
	if (!features.includes("can_run_prelaunch_actions")) {
		missing.push("can_run_prelaunch_actions");
	}
	for (const action of actions) {
		if (action.kind === "scaffold_workarea" && !features.includes("can_scaffold_workarea")) {
			if (!missing.includes("can_scaffold_workarea")) missing.push("can_scaffold_workarea");
		}
		if (action.kind === "clone_repo" && !features.includes("can_clone_repo")) {
			if (!missing.includes("can_clone_repo")) missing.push("can_clone_repo");
		}
	}
	return { ok: missing.length === 0, missing };
}

/**
 * Pure: return the first supervisor from `supervisors` that passes
 * validateAgainstSupervisor with zero errors, or null if none qualify.
 * Extracted so action-requests-service and ask-launch-handler can
 * perform supervisor selection without the async listSupervisors() call.
 *
 * When `prelaunchActions` is provided, supervisors lacking the required
 * capability flags are filtered out *before* the validation pass — a
 * supervisor that can run the agent but can't scaffold isn't capable for
 * this launch (bob's §10.2).
 */
export function pickFirstCapableSupervisor(
	template: SessionTemplateInput,
	mode: LaunchMode,
	supervisors: SupervisorRecord[],
	prelaunchActions?: PrelaunchAction[],
): SupervisorRecord | null {
	const candidates =
		prelaunchActions && prelaunchActions.length > 0
			? supervisors.filter((s) => supervisorSupportsPrelaunch(s, prelaunchActions).ok)
			: supervisors;
	for (const s of candidates) {
		const { errors } = validateAgainstSupervisor(template, s, mode);
		if (errors.length === 0) return s;
	}
	return null;
}

function quoteShellForSpec(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function providerCommandForSpec(agentType: LaunchableAgentType): string {
	return PROVIDER_COMMAND[agentType];
}

/**
 * The argv shown in a stored launch spec, built from the template alone: `--model`, the
 * mapping's privilege flags, then the headless flags. Nothing a client put in its own
 * `providerConfig.cliArgs` survives. The supervisor never executes these; it builds its
 * own argv from the launch row.
 */
export function buildStoredCliArgs(template: SessionTemplateInput, mode: LaunchMode): string[] {
	const cliArgs: string[] = [];
	if (template.model) cliArgs.push("--model", quoteShellForSpec(template.model));
	cliArgs.push(
		...privilegeCliArgs(template.agentType, template.approvalPolicy, template.sandboxMode),
	);
	if (template.agentType === "claude_code" && mode === "headless") {
		cliArgs.push("--print", "--output-format", "stream-json");
	}
	return cliArgs;
}

/**
 * Pure: construct a LaunchSpec from a normalized template + chosen mode +
 * chosen supervisor. Does not call any DB or async function.
 *
 * Required because LaunchRequestInput.launchSpec is mandatory and is
 * dereferenced at launch-validator.ts:140-141. Action requests must persist
 * a real LaunchSpec at creation time so the executor can pass it through
 * without re-deriving it (unless the supervisor changed at execute time,
 * in which case the executor calls this again for the rerouted supervisor).
 */
export function buildLaunchSpec(
	template: SessionTemplateInput,
	mode: LaunchMode,
	_supervisor: SupervisorRecord,
	prelaunchActions?: PrelaunchAction[],
): LaunchSpec {
	const agentType = template.agentType;
	const command = providerCommandForSpec(agentType);
	const instructionsFile = AGENT_METADATA[agentType].instructionsFile;
	const cliArgs = buildStoredCliArgs(template, mode);
	return {
		version: 1,
		launchCorrelationId: crypto.randomUUID(),
		managedMode: "unmanaged_preview",
		agentType,
		launchMode: mode,
		cwd: template.cwd,
		model: template.model ?? null,
		approvalPolicy: template.approvalPolicy ?? null,
		sandboxMode: template.sandboxMode ?? null,
		baseInstructions: template.baseInstructions ?? "",
		taskPrompt: template.taskPrompt ?? "",
		env: template.env ?? {},
		providerConfig: {
			command,
			cliArgs,
			instructionsFile,
		},
		...(prelaunchActions && prelaunchActions.length > 0 ? { prelaunchActions } : {}),
	};
}

export function buildTemplateHostCompatibility(
	template: SessionTemplateInput,
	supervisor: SupervisorRecord,
	requestedLaunchMode: LaunchMode,
): TemplateHostCompatibility {
	const validation = validateAgainstSupervisor(template, supervisor, requestedLaunchMode);
	const executablePath =
		template.agentType === "claude_code"
			? (supervisor.capabilities.executables?.claude?.resolvedPath ?? null)
			: (supervisor.capabilities.executables?.codex?.resolvedPath ?? null);

	return {
		supervisorId: supervisor.id,
		hostName: supervisor.hostName,
		status: supervisor.status,
		platform: supervisor.platform,
		arch: supervisor.arch,
		ok: validation.errors.length === 0,
		errors: validation.errors,
		warnings: validation.warnings,
		executablePath,
	};
}
