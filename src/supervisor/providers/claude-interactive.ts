import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privilegeMetadata } from "../../shared/launch-privileges.js";
import { writePrivateFileAtomicNoFollow } from "../../shared/private-file.js";
import type { LaunchRequest } from "../../shared/types.js";
import { loadSupervisorConfig, resolveHomeDir } from "../config.js";
import { childEnv } from "../services/own-trust-env.js";
import {
	SESSION_ID_PATTERN,
	isPrivateOwnEntry,
	isPrivateOwnStat,
} from "../services/private-store.js";
import type {
	ClaudePromptAction,
	InteractiveBridge,
	LaunchCallbacks,
	LaunchMetadata,
	TerminalOwner,
} from "./claude-shared.js";
import {
	appleScriptArgs,
	buildLaunchBaseArgs,
	buildLaunchEnv,
	buildPrompt,
	claudeLaunchPrivileges,
	escapeAppleScript,
	quoteShell,
} from "./claude-shared.js";

export { isPrivateOwnStat };

const bridgeScriptPath = fileURLToPath(
	new URL("../../../scripts/claude_terminal_bridge.py", import.meta.url),
);

const OWNER_FILE = "owner.json";

function bridgeDirFor(sessionId: string) {
	return join(resolveHomeDir(), ".agentpulse", "interactive", sessionId);
}

/**
 * The bridge this supervisor created for the session, or null when it didn't (or the id isn't
 * one of ours). The directory and the socket must be this user's own, private, and not
 * symlinks: a directory someone else could write to is not a place to send a prompt.
 */
export async function readOwnedBridge(sessionId: string): Promise<InteractiveBridge | null> {
	if (!SESSION_ID_PATTERN.test(sessionId)) return null;
	const controlDir = bridgeDirFor(sessionId);
	const configPath = join(controlDir, "bridge.json");
	const socketPath = join(controlDir, "control.sock");
	if (!(await isPrivateOwnEntry(controlDir, "directory"))) return null;
	if (!(await isPrivateOwnEntry(socketPath, "socket"))) return null;
	if (!(await Bun.file(configPath).exists())) return null;
	return { socketPath, configPath, controlDir };
}

async function readTerminalOwner(controlDir: string): Promise<TerminalOwner | null> {
	try {
		const raw = await Bun.file(join(controlDir, OWNER_FILE)).json();
		if (raw && (raw.app === "Terminal" || raw.app === "iTerm")) {
			return { app: raw.app, windowId: typeof raw.windowId === "string" ? raw.windowId : null };
		}
	} catch {}
	return null;
}

async function createInteractiveBridge(launch: LaunchRequest, command: string[]) {
	// The id becomes a directory name, so it is checked before anything is created.
	if (!SESSION_ID_PATTERN.test(launch.launchCorrelationId)) {
		throw new Error("The launch id can't be used as an interactive bridge name.");
	}
	const controlDir = bridgeDirFor(launch.launchCorrelationId);
	const socketPath = join(controlDir, "control.sock");
	const configPath = join(controlDir, "bridge.json");
	await mkdir(controlDir, { recursive: true });
	await chmod(controlDir, 0o700);
	// The bridge holds no credential and opens no connection: it spools its reports to disk and this
	// supervisor sends them. The nonce only tells a report written for this launch from a stale file left
	// in the directory by an earlier one; it is not a security control (any process of this user can read
	// this file).
	const bridgeConfig = {
		session_id: launch.launchCorrelationId,
		cwd: launch.cwd,
		command,
		env: buildLaunchEnv(launch),
		socket_path: socketPath,
		launchNonce: randomBytes(16).toString("hex"),
	};
	writePrivateFileAtomicNoFollow(configPath, JSON.stringify(bridgeConfig, null, 2));
	return {
		socketPath,
		configPath,
		controlDir,
	} satisfies InteractiveBridge;
}

async function runAppleScript(lines: string[], timeoutMs = 5000) {
	const proc = Bun.spawnSync({
		cmd: ["/usr/bin/osascript", ...appleScriptArgs(lines)],
		stdout: "pipe",
		stderr: "pipe",
		env: childEnv(),
		timeout: timeoutMs,
	});
	if (proc.signalCode === "SIGTERM") {
		throw new Error(
			"AppleScript timed out. AgentPulse needs macOS Automation/Accessibility permission to control Terminal for interactive prompt handoff.",
		);
	}
	if (proc.exitCode !== 0) {
		const stderr = new TextDecoder().decode(proc.stderr).trim();
		if (stderr.includes("Not authorized") || stderr.includes("not allowed assistive access")) {
			throw new Error(
				"AgentPulse is not authorized to control Terminal. Enable Automation and Accessibility permissions for the AgentPulse supervisor process.",
			);
		}
		throw new Error(stderr || "AppleScript command failed.");
	}
	return new TextDecoder().decode(proc.stdout).trim();
}

async function openMacTerminal(command: string, terminalPreference?: string) {
	const app = terminalPreference?.toLowerCase().includes("iterm") ? "iTerm" : "Terminal";
	if (app === "iTerm") {
		const script = [
			`tell application "iTerm"`,
			"activate",
			"create window with default profile",
			`tell current session of current window to write text "${escapeAppleScript(command)}"`,
			"delay 0.2",
			"return (id of current window as text)",
			"end tell",
		];
		const windowId = await runAppleScript(script);
		return { pid: null, owner: { app, windowId } satisfies TerminalOwner };
	}

	const script = [
		`tell application "Terminal"`,
		"activate",
		`do script "${escapeAppleScript(command)}"`,
		"delay 0.2",
		"return (id of front window as text)",
		"end tell",
	];
	const windowId = await runAppleScript(script);
	return { pid: null, owner: { app, windowId } satisfies TerminalOwner };
}

async function openLinuxTerminal(command: string, terminalSupport: string[]) {
	const choice = terminalSupport.find((terminal) =>
		["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"].includes(terminal),
	);
	if (!choice) {
		throw new Error("No supported Linux terminal command is available for interactive launches.");
	}

	if (choice === "gnome-terminal") {
		return spawn(choice, ["--", "bash", "-lc", command], {
			stdio: "ignore",
			detached: true,
			env: childEnv(),
		});
	}
	if (choice === "konsole") {
		return spawn(choice, ["-e", "bash", "-lc", command], {
			stdio: "ignore",
			detached: true,
			env: childEnv(),
		});
	}
	return spawn(choice, ["-e", "bash", "-lc", command], {
		stdio: "ignore",
		detached: true,
		env: childEnv(),
	});
}

export async function launchClaudeInteractiveRequest(
	launch: LaunchRequest,
	callbacks?: LaunchCallbacks,
) {
	const config = await loadSupervisorConfig();
	const executable =
		config.capabilities.executables?.claude?.resolvedPath || config.claudeCommand || "claude";
	const privileges = claudeLaunchPrivileges(launch);
	const args = buildLaunchBaseArgs(launch, executable);
	args.push("--", buildPrompt(launch));
	const bridge = await createInteractiveBridge(launch, args);
	callbacks?.admitBridgeSpool?.(launch.launchCorrelationId);
	const bridgeCommand = ["python3", bridgeScriptPath, "--config", bridge.configPath];

	const shellCommand = [
		`cd ${quoteShell(launch.cwd)}`,
		`exec ${bridgeCommand.map((value) => quoteShell(value)).join(" ")}`,
	].join("; ");

	if (process.env.AGENTPULSE_SUPERVISOR_DRY_RUN === "true") {
		return {
			pid: 0,
			metadata: {
				mode: "interactive_terminal",
				command: bridgeCommand,
				privileges: privilegeMetadata(privileges),
				resolvedExecutable: executable,
				startedAt: new Date().toISOString(),
				terminalSupport: config.capabilities.terminalSupport,
				shellCommand,
				interactiveBridge: bridge,
				dryRun: true,
			} satisfies LaunchMetadata,
		};
	}

	let proc;
	let terminalOwner: TerminalOwner | null = null;
	if (config.capabilities.os === "macos") {
		const opened = await openMacTerminal(shellCommand, config.terminalPreference);
		proc = opened;
		terminalOwner = opened.owner;
	} else if (config.capabilities.os === "linux") {
		proc = await openLinuxTerminal(shellCommand, config.capabilities.terminalSupport);
	} else {
		throw new Error(
			`Interactive terminal launches are not implemented on ${config.capabilities.os}.`,
		);
	}
	if ("unref" in proc && typeof proc.unref === "function") proc.unref();
	if (terminalOwner) {
		const ownerPath = join(bridge.controlDir, OWNER_FILE);
		await Bun.write(ownerPath, JSON.stringify(terminalOwner));
		await chmod(ownerPath, 0o600);
	}

	if (callbacks) {
		await callbacks.reportState({
			sessionId: launch.launchCorrelationId,
			launchRequestId: launch.id,
			agentType: "claude_code",
			cwd: launch.cwd,
			model: launch.model ?? null,
			status: "active",
			managedState: "interactive_terminal",
			providerSessionId: launch.launchCorrelationId,
			correlationSource: "launch_correlation_id",
			providerCapabilitySnapshot: config.capabilities as unknown as Record<string, unknown>,
			metadata: {
				launchMode: "interactive_terminal",
				pid: proc.pid ?? null,
				terminalOwner,
				interactiveBridge: bridge,
			},
		});
		await callbacks.reportEvents([
			{
				eventType: "InteractiveSessionLaunched",
				category: "system_event",
				content: "Interactive Claude session opened on the selected host terminal.",
				rawPayload: {
					launchMode: "interactive_terminal",
					pid: proc.pid ?? null,
					terminalOwner,
					interactiveBridge: bridge,
				},
			},
		]);
	}

	return {
		pid: proc.pid ?? null,
		metadata: {
			mode: "interactive_terminal",
			command: bridgeCommand,
			privileges: privilegeMetadata(privileges),
			resolvedExecutable: executable,
			startedAt: new Date().toISOString(),
			terminalSupport: config.capabilities.terminalSupport,
			terminalPreference: config.terminalPreference ?? null,
			shellCommand,
			terminalOwner,
			interactiveBridge: bridge,
		} satisfies LaunchMetadata,
	};
}

export async function promptClaudeInteractiveSession(
	action: ClaudePromptAction,
	callbacks?: LaunchCallbacks,
) {
	const config = await loadSupervisorConfig();
	// The bridge is found from this host's own records by session id; whatever the agent (or
	// the server's copy of its reports) says the socket path is never used.
	const interactiveBridge = await readOwnedBridge(action.sessionId);
	if (!interactiveBridge) {
		throw new Error(
			"Interactive prompt handoff is unavailable because this session is not using an owned interactive bridge.",
		);
	}
	const terminalOwner = await readTerminalOwner(interactiveBridge.controlDir);

	await new Promise<void>((resolve, reject) => {
		const socket = createConnection(interactiveBridge.socketPath, () => {
			socket.end(`${action.prompt.trim()}\n`);
		});
		socket.on("close", () => resolve());
		socket.on("error", (error) => reject(error));
	});

	if (callbacks) {
		await callbacks.reportState({
			sessionId: action.sessionId,
			agentType: "claude_code",
			cwd: action.cwd,
			model: action.model ?? null,
			status: "active",
			managedState: "interactive_terminal",
			providerSessionId: action.sessionId,
			correlationSource: "launch_correlation_id",
			providerCapabilitySnapshot: config.capabilities as unknown as Record<string, unknown>,
			metadata: {
				launchMode: "interactive_terminal",
				terminalOwner,
				interactiveBridge,
			},
		});
		await callbacks.reportEvents([
			{
				eventType: "InteractivePromptSubmitted",
				category: "prompt",
				content: action.prompt,
				rawPayload: { source: "agentpulse_workspace" },
			},
			{
				eventType: "InteractivePromptHandedOff",
				category: "system_event",
				content: "Prompt handed off to the owned interactive Claude session.",
				rawPayload: { source: "agentpulse_workspace", interactiveBridge },
			},
		]);
	}

	return {
		pid: null,
		metadata: {
			mode: "interactive_terminal",
			command: [],
			resolvedExecutable:
				config.capabilities.executables?.claude?.resolvedPath || config.claudeCommand || "claude",
			startedAt: new Date().toISOString(),
			terminalSupport: config.capabilities.terminalSupport,
			terminalPreference: config.terminalPreference ?? null,
			terminalOwner,
			interactiveBridge,
			resume: true,
		} satisfies LaunchMetadata,
	};
}
