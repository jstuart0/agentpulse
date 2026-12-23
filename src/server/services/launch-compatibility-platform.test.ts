/** Directories are judged by the host's platform, whatever system this server runs on. */
import { describe, expect, test } from "bun:test";
import type { SessionTemplateInput, SupervisorRecord } from "../../shared/types.js";
import { validateAgainstSupervisor } from "./launch-compatibility.js";
import { normalizeTemplateInput } from "./template-preview.js";

function host(platform: string, trustedRoots: string[]): SupervisorRecord {
	return {
		id: "h",
		hostName: "box",
		platform,
		arch: "x64",
		version: "1",
		capabilities: {
			version: 1,
			agentTypes: ["claude_code", "codex_cli"],
			launchModes: ["headless", "managed_codex"],
			os: platform,
			terminalSupport: [],
			features: ["enforces_launch_privileges"],
			executables: {
				claude: { available: true, command: "claude", resolvedPath: "/bin/claude" },
				codex: { available: true, command: "codex", resolvedPath: "/bin/codex" },
			},
		},
		trustedRoots,
		status: "connected",
		capabilitySchemaVersion: 1,
		configSchemaVersion: 1,
		lastHeartbeatAt: "",
		heartbeatLeaseExpiresAt: "",
		createdAt: "",
		updatedAt: "",
	} as unknown as SupervisorRecord;
}

function template(cwd: string): SessionTemplateInput {
	return {
		name: "t",
		agentType: "claude_code",
		cwd,
		baseInstructions: "",
		taskPrompt: "",
		model: null,
		approvalPolicy: "untrusted",
		sandboxMode: null,
		env: {},
	};
}

const errorsFor = (platform: string, roots: string[], cwd: string) =>
	validateAgainstSupervisor(template(cwd), host(platform, roots), "headless").errors;
const NOT_FULL = "Not a full path on box";
const OUTSIDE = "Working directory is outside the supervisor's trusted roots.";

describe("a darwin host", () => {
	const roots = ["/Users/a/work"];
	test("accepts a path under its root", () => {
		expect(errorsFor("darwin", roots, "/Users/a/work/x")).toEqual([]);
	});
	test("refuses a Windows path and a current-drive path as not full", () => {
		for (const cwd of ["C:\\work", "\\foo", "work/x"]) {
			const errors = errorsFor("darwin", roots, cwd);
			expect(errors.some((e) => e.startsWith(NOT_FULL))).toBe(true);
		}
	});
});

describe("a win32 host", () => {
	const roots = ["C:\\Work"];
	test("accepts a path under its root with any drive-letter case", () => {
		expect(errorsFor("win32", roots, "c:\\Work\\x")).toEqual([]);
		expect(errorsFor("win32", roots, "C:\\Work\\x")).toEqual([]);
	});
	test("a folder that differs from the root only by case is refused, saying how to fix it", () => {
		const errors = errorsFor("win32", roots, "C:\\work\\x");
		expect(errors).toEqual([`${OUTSIDE} Match the trusted folder's capitalisation exactly.`]);
		expect(errorsFor("win32", roots, "D:\\x")).toEqual([OUTSIDE]);
	});
	test("refuses other drives, .., UNC, device paths and rooted-on-current-drive paths", () => {
		expect(errorsFor("win32", roots, "D:\\x")).toContain(OUTSIDE);
		expect(errorsFor("win32", roots, "C:\\Work\\..\\x")).toContain(OUTSIDE);
		expect(errorsFor("win32", roots, "\\\\srv\\share\\x")).toContain(OUTSIDE);
		for (const cwd of ["\\\\?\\C:\\Work\\x", "/Users/a", "\\Work\\x"]) {
			expect(errorsFor("win32", roots, cwd).some((e) => e.startsWith(NOT_FULL))).toBe(true);
		}
	});
	test("UNC roots compare their server and share without case", () => {
		const unc = ["\\\\srv\\share\\proj"];
		expect(errorsFor("win32", unc, "\\\\srv\\share\\proj\\x")).toEqual([]);
		expect(errorsFor("win32", unc, "\\\\SRV\\Share\\proj\\x")).toEqual([]);
		expect(errorsFor("win32", unc, "\\\\srv\\other\\x")).toContain(OUTSIDE);
	});
});

describe("platforms the server can't judge", () => {
	test("cygwin is refused with its reason", () => {
		const errors = errorsFor("cygwin", ["/cygdrive/c"], "/cygdrive/c/x");
		expect(errors.some((e) => e.includes("Cygwin"))).toBe(true);
	});
	test("an unknown platform is refused naming it", () => {
		const errors = errorsFor("macos", ["/a"], "/a/x");
		expect(errors).toContain("Unknown host platform 'macos'. Update the supervisor on that host.");
	});
});

describe("normalizeTemplateInput", () => {
	test("keeps a Windows or POSIX full path byte for byte", () => {
		for (const cwd of ["C:\\Work\\x", "c:/work/x", "\\\\srv\\share\\x", "/Users/a/work"]) {
			expect(normalizeTemplateInput({ name: "n", cwd }).cwd).toBe(cwd);
		}
	});
	test("a relative path is still resolved against this server", () => {
		const cwd = normalizeTemplateInput({ name: "n", cwd: "work/x" }).cwd;
		expect(cwd.endsWith("work/x") || cwd.endsWith("work\\x")).toBe(true);
		expect(cwd).not.toBe("work/x");
	});
});
