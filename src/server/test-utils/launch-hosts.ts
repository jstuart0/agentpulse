/** Supervisor rows for tests that launch: a live host that can run Claude Code and Codex. */
import { getDb } from "../db/client.js";
import { supervisors } from "../db/schema/index.js";

export interface SeedLaunchHostOptions {
	id?: string;
	hostName?: string;
	platform?: string;
	trustedRoots?: string[];
	features?: string[];
	status?: "connected" | "offline";
	ownerUserId?: string | null;
	os?: string;
}

export async function seedLaunchHost(opts: SeedLaunchHostOptions = {}): Promise<string> {
	const id = opts.id ?? "ql-host";
	const now = new Date().toISOString();
	const live = (opts.status ?? "connected") === "connected";
	await getDb()
		.insert(supervisors)
		.values({
			id,
			hostName: opts.hostName ?? id,
			platform: opts.platform ?? "linux",
			arch: "x64",
			version: "1.0.0",
			capabilities: {
				version: 1,
				agentTypes: ["claude_code", "codex_cli"],
				launchModes: ["headless", "interactive_terminal", "managed_codex"],
				os: opts.os ?? "linux",
				terminalSupport: ["terminal"],
				features: opts.features ?? ["enforces_launch_privileges"],
				executables: {
					claude: { available: true, command: "claude", resolvedPath: "/bin/claude" },
					codex: { available: true, command: "codex", resolvedPath: "/bin/codex" },
				},
			},
			trustedRoots: opts.trustedRoots ?? ["/tmp/ql"],
			status: live ? "connected" : "offline",
			lastHeartbeatAt: now,
			heartbeatLeaseExpiresAt: new Date(Date.now() + (live ? 3_600_000 : -3_600_000)).toISOString(),
			ownerUserId: opts.ownerUserId ?? null,
			createdAt: now,
			updatedAt: now,
		} as never);
	return id;
}
