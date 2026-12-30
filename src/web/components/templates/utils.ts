import { format } from "date-fns";
import {
	APPROVAL_POLICIES,
	type AgentType,
	type ApprovalPolicy,
	type LaunchMode,
	type LaunchableAgentType,
	SANDBOX_MODES,
	type SandboxMode,
	type SessionTemplateInput,
	type SupervisorRecord,
	type TemplateHostCompatibility,
	type TemplatePreview,
} from "../../../shared/types.js";

export type AgentFilter = "all" | AgentType;

// Dropdown values include the leading "" to render the "(inherit)"
// sentinel option. Members are derived from the canonical const lists
// in shared/types.ts so adding a new policy/mode flows through here.
// 'auto' and 'on-failure' can't be applied to either agent (the supervisor refuses them), so
// they are not offered. A template that still carries one is shown by the editor with a
// one-click change to 'manual'; nothing rewrites it silently.
const UNOFFERED_APPROVAL_POLICIES: ApprovalPolicy[] = ["auto", "on-failure"];
export const approvalPolicies: Array<ApprovalPolicy | ""> = [
	"",
	...APPROVAL_POLICIES.filter((value) => !UNOFFERED_APPROVAL_POLICIES.includes(value)),
];

/** Claude Code has no sandbox, so the sandbox setting isn't offered for it at all. */
export function sandboxModesFor(agentType: AgentType): Array<SandboxMode | ""> {
	return agentType === "claude_code" ? [] : ["", ...SANDBOX_MODES];
}

export function createBlankTemplate(
	agentType: LaunchableAgentType = "codex_cli",
): SessionTemplateInput {
	return {
		name: "New template",
		description: "",
		agentType,
		cwd: "",
		baseInstructions: "",
		taskPrompt: "",
		model: "",
		approvalPolicy: null,
		sandboxMode: null,
		env: {},
		tags: [],
		isFavorite: false,
	};
}

export const launchModeLabels: Record<LaunchMode, string> = {
	headless: "Headless task",
	interactive_terminal: "Interactive terminal",
	managed_codex: "Managed Codex",
};

export function getLaunchModeOptions(agentType: LaunchableAgentType) {
	if (agentType === "claude_code") {
		return [
			{
				value: "headless" as const,
				label: launchModeLabels.headless,
				description:
					"Dispatch a task from AgentPulse, capture visible output, and finish in the dashboard.",
			},
			{
				value: "interactive_terminal" as const,
				label: launchModeLabels.interactive_terminal,
				description:
					"Open a real Claude session on the host so you can keep driving it there while AgentPulse observes.",
			},
		];
	}

	return [
		{
			value: "managed_codex" as const,
			label: launchModeLabels.managed_codex,
			description:
				"Launch Codex through the managed app-server path with thread-title sync and lifecycle control.",
		},
	];
}

export function defaultLaunchModeForAgent(agentType: LaunchableAgentType): LaunchMode {
	return agentType === "claude_code" ? "headless" : "managed_codex";
}

export function parseEnvLines(raw: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const eqIndex = trimmed.indexOf("=");
		if (eqIndex <= 0) continue;
		const key = trimmed.slice(0, eqIndex).trim();
		const value = trimmed.slice(eqIndex + 1).trim();
		if (key) env[key] = value;
	}
	return env;
}

export function envToLines(env: Record<string, string>) {
	return Object.entries(env)
		.map(([key, value]) => `${key}=${value}`)
		.join("\n");
}

export function tagsToString(tags: string[]) {
	return tags.join(", ");
}

export function parseTags(raw: string) {
	return raw
		.split(",")
		.map((tag) => tag.trim())
		.filter(Boolean);
}

export function formatLaunchTime(value: string | null | undefined) {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return format(date, "MMM d, yyyy h:mm:ss a");
}

// WS6 Validation unification: host-compatibility rules (trusted roots,
// executable presence, launch-mode support, interactive-terminal
// readiness) live exclusively in the backend's template-preview service
// and are surfaced via TemplatePreview.hostCompatibility. Do not
// reintroduce rule computation on the browser — render preview results
// only.

/**
 * Each supervisor with the server's verdict for it: the preview's own row (its `ok`, `errors` and `warnings`
 * unchanged), or a "Preview unavailable" row for a host the preview didn't name. No rule is computed here.
 */
export function joinHostCompatibility(
	supervisors: readonly SupervisorRecord[],
	preview: Pick<TemplatePreview, "hostCompatibility"> | null,
): Array<{ supervisor: SupervisorRecord; compatibility: TemplateHostCompatibility }> {
	const byId = new Map((preview?.hostCompatibility ?? []).map((row) => [row.supervisorId, row]));
	return supervisors.map((supervisor) => ({
		supervisor,
		compatibility: byId.get(supervisor.id) ?? {
			supervisorId: supervisor.id,
			hostName: supervisor.hostName,
			status: supervisor.status,
			platform: supervisor.platform,
			arch: supervisor.arch,
			ok: false,
			errors: ["Preview unavailable for this host."],
			warnings: [],
			executablePath: null,
		},
	}));
}

/** The editor and preview are shown for a chosen template or a new one being written, not by default (audit M6). */
export function templateEditorOpen(selectedId: string | null, composing: boolean): boolean {
	return composing || selectedId !== null;
}

/** Counts of hosts and launches are drawn once there is something to count; with neither they are zeros above the "connect a machine" note. */
export function showTemplateTiles(hostCount: number, launchCount: number): boolean {
	return hostCount > 0 || launchCount > 0;
}
