import { resolve } from "node:path";
import { AGENT_METADATA, isLaunchable } from "../../shared/constants.js";
import { launchEnvErrors } from "../../shared/launch-env-policy.js";
import {
	agentDefaultsWarning,
	describeEffectivePrivileges,
	privilegeCliArgs,
	resolveLaunchPrivileges,
} from "../../shared/launch-privileges.js";
import type {
	ApprovalPolicy,
	LaunchMode,
	LaunchRoutingPolicy,
	LaunchSpec,
	LaunchableAgentType,
	ProviderLaunchGuidance,
	SandboxMode,
	SessionTemplateInput,
	TemplatePreview,
} from "../../shared/types.js";
import { isFullHostPath } from "./host-paths.js";
import { PROVIDER_COMMAND, buildTemplateHostCompatibility } from "./launch-compatibility.js";
import { listSupervisors } from "./supervisor-registry.js";
const SUSPICIOUS_ENV_NAMES = new Set([
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"AWS_SECRET_ACCESS_KEY",
	"GITHUB_TOKEN",
	"SSH_AUTH_SOCK",
]);

function sanitizeString(value: unknown, fallback = ""): string {
	if (typeof value !== "string") return fallback;
	return value.replace(/\0/g, "").trim();
}

function sanitizeNullableString(value: unknown): string | null {
	const sanitized = sanitizeString(value);
	return sanitized.length > 0 ? sanitized : null;
}

function sanitizeEnv(env: unknown): Record<string, string> {
	if (!env || typeof env !== "object" || Array.isArray(env)) return {};
	const result: Record<string, string> = {};
	for (const [key, rawValue] of Object.entries(env)) {
		const cleanKey = sanitizeString(key);
		if (!cleanKey) continue;
		if (typeof rawValue !== "string") continue;
		// NUL is kept so the launch checks can refuse it, rather than being quietly dropped.
		result[cleanKey] = rawValue.trim();
	}
	return result;
}

function sanitizeTags(tags: unknown): string[] {
	if (!Array.isArray(tags)) return [];
	return tags
		.map((tag) => sanitizeString(tag))
		.filter(Boolean)
		.slice(0, 20);
}

function quoteShell(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function normalizeTemplateInput(input: Partial<SessionTemplateInput>): SessionTemplateInput {
	// The codex_cli default applies only when agentType is absent. An
	// explicitly supplied non-launchable value (e.g. "copilot_cli") passes
	// through unchanged, so validateTemplateInput below can reject it with a
	// real error instead of this silently coercing it away (D5 Pattern A').
	const agentType = (
		input.agentType === undefined ? "codex_cli" : input.agentType
	) as LaunchableAgentType;
	const cwdInput = sanitizeString(input.cwd);
	// A full path on any platform is kept as written (the host's own rules judge it); anything else is
	// resolved against this server's directory, as a saved template's relative path always was.
	const isFull = isFullHostPath("posix", cwdInput) || isFullHostPath("win32", cwdInput);
	const cwd = cwdInput ? (isFull ? cwdInput : resolve(process.cwd(), cwdInput)) : "";
	return {
		name: sanitizeString(input.name),
		description: sanitizeNullableString(input.description),
		agentType,
		cwd,
		baseInstructions: sanitizeString(input.baseInstructions),
		taskPrompt: sanitizeString(input.taskPrompt),
		model: sanitizeNullableString(input.model),
		approvalPolicy: (sanitizeNullableString(input.approvalPolicy) as ApprovalPolicy | null) ?? null,
		sandboxMode: (sanitizeNullableString(input.sandboxMode) as SandboxMode | null) ?? null,
		env: sanitizeEnv(input.env),
		tags: sanitizeTags(input.tags),
		isFavorite: Boolean(input.isFavorite),
	};
}

export function validateTemplateInput(input: SessionTemplateInput) {
	const errors: string[] = [];
	const warnings: string[] = [];
	const baseInstructions = input.baseInstructions ?? "";
	const taskPrompt = input.taskPrompt ?? "";
	const env = input.env ?? {};

	if (!input.name) errors.push("Name is required.");
	if (!isLaunchable(input.agentType)) errors.push("Agent type must be claude_code or codex_cli.");
	if (!input.cwd) errors.push("Working directory is required.");

	if (input.name.length > 120) errors.push("Name must be 120 characters or fewer.");
	if (baseInstructions.length > 20000)
		errors.push("Base instructions must be 20,000 characters or fewer.");
	if (taskPrompt.length > 12000) errors.push("Task prompt must be 12,000 characters or fewer.");

	if (input.cwd.split(/[\\/]/).includes("..")) {
		errors.push("Working directory may not contain '..' segments.");
	}
	// Whether the directory exists is the target machine's to say: the supervisor
	// checks it on its own disk when the launch starts. This process's disk is the
	// wrong machine for a remote supervisor, and answering "exists or not" for any
	// path a caller names would be a probe of the server's filesystem.
	if (!baseInstructions) warnings.push("Base instructions are empty.");
	if (!taskPrompt) warnings.push("Task prompt is empty.");
	if (baseInstructions.length > 8000) warnings.push("Base instructions are unusually large.");

	errors.push(...launchEnvErrors(env));
	if (taskPrompt.startsWith("-")) {
		errors.push(
			"Task prompt can't start with '-': it could be read as a command-line option. Start it with a word instead.",
		);
	}
	if (isLaunchable(input.agentType)) {
		const privileges = resolveLaunchPrivileges(
			input.agentType,
			input.approvalPolicy,
			input.sandboxMode,
		);
		if (privileges.ok) {
			const defaulted = agentDefaultsWarning(privileges);
			if (defaulted) warnings.push(defaulted);
		} else {
			errors.push(...privileges.errors);
		}
	}

	for (const envName of Object.keys(env)) {
		if (SUSPICIOUS_ENV_NAMES.has(envName)) {
			warnings.push(
				`Environment variable ${envName} looks like a secret and should probably stay outside a saved template.`,
			);
		}
	}

	return { errors, warnings };
}

function buildProviderGuidance(
	agentType: LaunchableAgentType,
	template: SessionTemplateInput,
	correlationId: string,
	requestedLaunchMode: LaunchMode,
): ProviderLaunchGuidance {
	const base = [`cd ${quoteShell(template.cwd)}`];
	const provider = PROVIDER_COMMAND[agentType];
	const args: string[] = [];

	if (template.model) args.push(`--model ${quoteShell(template.model)}`);
	args.push(...privilegeCliArgs(agentType, template.approvalPolicy, template.sandboxMode));
	if (agentType === "claude_code" && requestedLaunchMode === "headless") {
		args.push("--print", "--output-format", "stream-json");
	}

	const command = [provider, ...args].join(" ");
	const notes =
		agentType === "claude_code"
			? requestedLaunchMode === "headless"
				? [
						"Headless mode runs Claude in non-interactive print mode and captures visible output back into AgentPulse.",
						"Use this when you want to dispatch a task from the dashboard and inspect progress/output without owning a terminal.",
						`Launch correlation id: ${correlationId}`,
					]
				: [
						"Interactive terminal mode opens a real terminal-backed Claude session on the selected host.",
						"Use this when you want to keep driving the session in Claude itself while AgentPulse observes it.",
						`Launch correlation id: ${correlationId}`,
					]
			: [
					requestedLaunchMode === "managed_codex"
						? "Managed Codex mode launches through the app-server control channel and keeps thread-title sync active."
						: "Preview only. Codex interactive/headless launch paths are not implemented yet.",
					"Enable thread-title in /statusline later if you want the managed session name visible in the TUI.",
					`Launch correlation id: ${correlationId}`,
				];

	return {
		label: AGENT_METADATA[agentType].label,
		command: [...base, command].join(" && "),
		recommended: agentType === template.agentType,
		notes,
	};
}

export async function buildTemplatePreview(
	input: Partial<SessionTemplateInput>,
	options?: {
		requestedLaunchMode?: LaunchMode;
		requestedSupervisorId?: string | null;
		routingPolicy?: LaunchRoutingPolicy | null;
	},
): Promise<TemplatePreview> {
	const normalizedTemplate = normalizeTemplateInput(input);
	const requestedLaunchMode = options?.requestedLaunchMode ?? "interactive_terminal";
	const launchCorrelationId = crypto.randomUUID();
	// normalizedTemplate.agentType is typed LaunchableAgentType, but
	// normalizeTemplateInput deliberately passes an explicit non-launchable
	// value through unchanged (D5 Pattern A') so validateTemplateInput below
	// can reject it with a real 400 — that means it can be a lie at runtime
	// here. Guard the keyed lookups so an invalid agentType can't crash this
	// function before validation ever runs (ian, Phase 1 mid-build): the
	// fallback is display-only, since an invalid agentType is always
	// rejected below and by the route's own post-preview validation.
	const previewAgentType = isLaunchable(normalizedTemplate.agentType)
		? normalizedTemplate.agentType
		: "codex_cli";
	const providerCommand = PROVIDER_COMMAND[previewAgentType];
	const instructionsFile = AGENT_METADATA[previewAgentType].instructionsFile;

	const launchSpec: LaunchSpec = {
		version: 1,
		launchCorrelationId,
		managedMode: "unmanaged_preview",
		agentType: normalizedTemplate.agentType,
		launchMode: requestedLaunchMode,
		cwd: normalizedTemplate.cwd,
		model: normalizedTemplate.model ?? null,
		approvalPolicy: normalizedTemplate.approvalPolicy ?? null,
		sandboxMode: normalizedTemplate.sandboxMode ?? null,
		baseInstructions: normalizedTemplate.baseInstructions ?? "",
		taskPrompt: normalizedTemplate.taskPrompt ?? "",
		env: normalizedTemplate.env ?? {},
		providerConfig: {
			command: providerCommand,
			cliArgs: [
				...(normalizedTemplate.model ? ["--model", normalizedTemplate.model] : []),
				...privilegeCliArgs(
					previewAgentType,
					normalizedTemplate.approvalPolicy,
					normalizedTemplate.sandboxMode,
				),
			],
			instructionsFile,
		},
	};

	const validation = validateTemplateInput(normalizedTemplate);
	const supervisors = await listSupervisors();
	const hostCompatibility = supervisors.map((supervisor) =>
		buildTemplateHostCompatibility(normalizedTemplate, supervisor, requestedLaunchMode),
	);
	const firstCapableHostId =
		hostCompatibility.find((candidate) => candidate.status === "connected" && candidate.ok)
			?.supervisorId ?? null;

	return {
		normalizedTemplate,
		launchSpec,
		guidance: {
			claudeCode: buildProviderGuidance(
				"claude_code",
				normalizedTemplate,
				launchCorrelationId,
				requestedLaunchMode,
			),
			codexCli: buildProviderGuidance(
				"codex_cli",
				normalizedTemplate,
				launchCorrelationId,
				requestedLaunchMode,
			),
		},
		warnings: validation.warnings,
		hostCompatibility,
		firstCapableHostId,
		effectivePrivileges: describeEffectivePrivileges(
			previewAgentType,
			normalizedTemplate.approvalPolicy,
			normalizedTemplate.sandboxMode,
		),
	};
}
