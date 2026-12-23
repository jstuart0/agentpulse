import { describe, expect, test } from "bun:test";
import { describeEffectivePrivileges } from "./launch-privileges.js";
import {
	CLAUDE_NO_SANDBOX_LINE,
	FINGERPRINT_FIELDS,
	PENDING_KEY_PREFIX,
	PENDING_TTL_MS,
	type PendingAttempt,
	type PendingStorage,
	QUICK_LAUNCH_INFO_WARNINGS,
	QUICK_LAUNCH_PRIVILEGE_DEFAULTS,
	QUICK_LAUNCH_SUPPRESSED_WARNINGS,
	buildQuickLaunchBody,
	buildQuickPreviewBody,
	classifyCreateOutcome,
	clearPending,
	defaultHostId,
	defaultQuickLaunchForm,
	directorySuggestions,
	fingerprintContent,
	firstRunLaunchOffer,
	formFromBody,
	newQuickLaunchId,
	previewMatchesForm,
	privilegeLabel,
	purgeAllPending,
	quickLaunchKey,
	readPending,
	writePending,
} from "./quick-launch.js";
import type { LaunchSpec } from "./types.js";

function memoryStorage(): PendingStorage & { dump(): Record<string, string> } {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		key: (i) => [...map.keys()][i] ?? null,
		getItem: (k) => map.get(k) ?? null,
		setItem: (k, v) => void map.set(k, v),
		removeItem: (k) => void map.delete(k),
		dump: () => Object.fromEntries(map),
	};
}

class FakeApiError extends Error {
	readonly name = "ApiError";
	constructor(readonly status: number) {
		super(`status ${status}`);
	}
}

function spec(over: Partial<LaunchSpec> = {}): LaunchSpec {
	return {
		version: 1,
		launchCorrelationId: "preview-id-1",
		managedMode: "unmanaged_preview",
		agentType: "claude_code",
		launchMode: "headless",
		cwd: "/tmp/ql",
		model: null,
		approvalPolicy: "untrusted",
		sandboxMode: null,
		baseInstructions: "",
		taskPrompt: "",
		env: {},
		providerConfig: { command: "claude", cliArgs: [], instructionsFile: "CLAUDE.md" },
		...over,
	};
}

function formWith(over = {}) {
	return { ...defaultQuickLaunchForm("claude_code"), hostId: "h1", cwd: "/tmp/ql", ...over };
}

describe("privilege defaults", () => {
	test("resolve ok with the exact flags", () => {
		const claude = QUICK_LAUNCH_PRIVILEGE_DEFAULTS.claude_code;
		const codex = QUICK_LAUNCH_PRIVILEGE_DEFAULTS.codex_cli;
		const c = describeEffectivePrivileges("claude_code", claude.approvalPolicy, claude.sandboxMode);
		const x = describeEffectivePrivileges("codex_cli", codex.approvalPolicy, codex.sandboxMode);
		expect(c?.enforcedArgs).toEqual(["--permission-mode", "default"]);
		expect(x?.enforcedArgs).toEqual([
			"--sandbox",
			"workspace-write",
			"--ask-for-approval",
			"untrusted",
		]);
	});

	test("permissiveness per agent", () => {
		const claude = QUICK_LAUNCH_PRIVILEGE_DEFAULTS.claude_code;
		const codex = QUICK_LAUNCH_PRIVILEGE_DEFAULTS.codex_cli;
		const c = describeEffectivePrivileges("claude_code", claude.approvalPolicy, claude.sandboxMode);
		const x = describeEffectivePrivileges("codex_cli", codex.approvalPolicy, codex.sandboxMode);
		expect(x?.approvalPolicy.permissive).toBe(false);
		expect(x?.sandboxMode.permissive).toBe(false);
		expect(c?.approvalPolicy.permissive).toBe(false);
		expect(c?.sandboxMode.permissive).toBe(true);
		const own = describeEffectivePrivileges("claude_code", null, null);
		expect(own?.approvalPolicy.permissive).toBe(true);
	});

	test("Agent default is null, never the string default", () => {
		const form = formWith({ approvalPolicy: null, sandboxMode: null });
		const preview = buildQuickPreviewBody(form);
		const body = buildQuickLaunchBody(form, spec({ approvalPolicy: null }), "quick-1");
		expect(preview.approvalPolicy).toBeNull();
		expect(preview.sandboxMode).toBeNull();
		expect(body.template.approvalPolicy).toBeNull();
		expect(body.template.sandboxMode).toBeNull();
		expect(JSON.stringify(body.template)).not.toContain('"default"');
	});
});

describe("privilegeLabel wording", () => {
	test("every result is pinned", () => {
		expect(privilegeLabel("claude_code", "headless", "untrusted", null)).toEqual({
			approval:
				"Restricted run: anything your Claude or project settings don't already allow is refused (nobody can approve it)",
			sandbox:
				"No sandbox: Claude Code has none, so whatever is allowed runs with your user's permissions.",
		});
		expect(privilegeLabel("claude_code", "interactive_terminal", "untrusted", null)).toEqual({
			approval: "Asks in the host's terminal before edits and commands",
			sandbox: CLAUDE_NO_SANDBOX_LINE,
		});
		expect(privilegeLabel("claude_code", "headless", null, null)).toEqual({
			approval: "Your Claude settings decide: edits and commands they allow run without asking",
			sandbox: CLAUDE_NO_SANDBOX_LINE,
		});
		expect(privilegeLabel("codex_cli", "managed_codex", "untrusted", "workspace-write")).toEqual({
			approval: "Asks before running commands; file changes stay inside the directory",
			sandbox: null,
		});
		expect(privilegeLabel("codex_cli", "managed_codex", "untrusted", "read-only")).toEqual({
			approval: "Asks before running commands; can't change files",
			sandbox: null,
		});
		expect(privilegeLabel("codex_cli", "managed_codex", "untrusted", null)).toEqual({
			approval: "Asks before running commands",
			sandbox: "Sandbox: the agent's own setting on the host",
		});
		expect(privilegeLabel("codex_cli", "managed_codex", null, "workspace-write")).toEqual({
			approval: "Approval: the agent's own setting on the host",
			sandbox: "File changes stay inside the directory",
		});
		expect(privilegeLabel("codex_cli", "managed_codex", null, "read-only")).toEqual({
			approval: "Approval: the agent's own setting on the host",
			sandbox: "Can't change files",
		});
		expect(privilegeLabel("codex_cli", "managed_codex", null, null)).toEqual({
			approval: "Approval: the agent's own setting on the host",
			sandbox: "Sandbox: the agent's own setting on the host",
		});
	});

	test("no Claude result claims read-only", () => {
		for (const mode of ["headless", "interactive_terminal"] as const) {
			for (const approval of ["untrusted", null] as const) {
				const lines = privilegeLabel("claude_code", mode, approval, null);
				expect(`${lines.approval} ${lines.sandbox}`.toLowerCase()).not.toContain("read-only");
			}
		}
	});
});

describe("request bodies", () => {
	test("the launch body has no env keys and no prelaunch actions of its own", () => {
		const body = buildQuickLaunchBody(formWith({ prompt: "go" }), spec(), "quick-1");
		expect(Object.keys(body.template.env)).toEqual([]);
		expect("prelaunchActions" in body).toBe(false);
		expect(body.template.taskPrompt).toBe("go");
		expect(body.metadata).toEqual({ clientRequestId: "quick-1" });
		expect(body.routingPolicy).toBe("manual_target");
		expect(body.requestedSupervisorId).toBe("h1");
	});

	test("the session name is trimmed and capped at 120", () => {
		const long = `  ${"n".repeat(200)}  `;
		const body = buildQuickLaunchBody(formWith({ sessionName: long }), spec(), "quick-1");
		expect(body.desiredDisplayName).toBe("n".repeat(120));
		expect(
			buildQuickLaunchBody(formWith({ sessionName: "  " }), spec(), "q").desiredDisplayName,
		).toBe(null);
	});

	test("the id is quick-<uuid>", () => {
		expect(newQuickLaunchId()).toMatch(/^quick-[0-9a-f-]{36}$/);
	});
});

describe("fingerprintContent", () => {
	const base = () => buildQuickLaunchBody(formWith({ prompt: "p" }), spec(), "quick-1");

	test("ignores the preview's own id and the metadata", () => {
		const a = base();
		const b = buildQuickLaunchBody(
			formWith({ prompt: "p" }),
			spec({ launchCorrelationId: "another-preview" }),
			"quick-2",
		);
		expect(fingerprintContent(b)).toBe(fingerprintContent(a));
	});

	test("changes for each fingerprint field", () => {
		const ref = fingerprintContent(base());
		const variants = [
			buildQuickLaunchBody(formWith({ prompt: "p", hostId: "h2" }), spec(), "q"),
			buildQuickLaunchBody(formWith({ prompt: "p", sessionName: "x" }), spec(), "q"),
			buildQuickLaunchBody(
				formWith({ prompt: "p", launchMode: "interactive_terminal" }),
				spec(),
				"q",
			),
			buildQuickLaunchBody(formWith({ prompt: "p", cwd: "/tmp/ql/b" }), spec(), "q"),
			buildQuickLaunchBody(formWith({ prompt: "q" }), spec(), "q"),
			buildQuickLaunchBody(formWith({ prompt: "p", approvalPolicy: null }), spec(), "q"),
			buildQuickLaunchBody(formWith({ prompt: "p", sandboxMode: "read-only" }), spec(), "q"),
			buildQuickLaunchBody(
				formWith({ prompt: "p" }),
				spec({ providerConfig: { command: "x", cliArgs: ["a"], instructionsFile: "CLAUDE.md" } }),
				"q",
			),
			buildQuickLaunchBody(formWith({ prompt: "p" }), spec({ env: { A: "1" } }), "q"),
		];
		for (const variant of variants) expect(fingerprintContent(variant)).not.toBe(ref);
	});

	test("the field set equals the server's list", () => {
		// Written out from requestFingerprint() in src/server/services/launch-validator.ts (~line 232).
		// A field added on either side fails here.
		expect(([...FINGERPRINT_FIELDS.top] as string[]).sort()).toEqual(
			[
				"templateId",
				"requestedSupervisorId",
				"routingPolicy",
				"mode",
				"desiredDisplayName",
				"template",
				"spec",
			].sort(),
		);
		expect(([...FINGERPRINT_FIELDS.template] as string[]).sort()).toEqual(
			[
				"agentType",
				"cwd",
				"baseInstructions",
				"taskPrompt",
				"model",
				"approvalPolicy",
				"sandboxMode",
				"env",
			].sort(),
		);
		const sample = JSON.parse(fingerprintContent(base())) as Record<string, unknown>;
		expect(Object.keys(sample).sort()).toEqual(([...FINGERPRINT_FIELDS.top] as string[]).sort());
	});
});

describe("classifyCreateOutcome", () => {
	test("4xx answers store nothing", () => {
		for (const status of [400, 403, 409]) {
			expect(classifyCreateOutcome({ error: new FakeApiError(status) })).toBe("nothing_stored");
		}
	});
	test("5xx, thrown fetches, bounces and unreadable bodies may have stored one", () => {
		expect(classifyCreateOutcome({ error: new FakeApiError(502) })).toBe("maybe_stored");
		expect(classifyCreateOutcome({ error: new FakeApiError(504) })).toBe("maybe_stored");
		expect(classifyCreateOutcome({ error: new TypeError("Failed to fetch") })).toBe("maybe_stored");
		expect(classifyCreateOutcome({ error: new Error("auth bounce") })).toBe("maybe_stored");
		expect(classifyCreateOutcome({ error: new SyntaxError("bad json") })).toBe("maybe_stored");
		expect(classifyCreateOutcome({ error: "weird" })).toBe("maybe_stored");
	});
	test("2xx: openable, or rejected", () => {
		expect(classifyCreateOutcome({ result: { launchRequest: { status: "validated" } } })).toBe(
			"stored_openable",
		);
		expect(classifyCreateOutcome({ result: { launchRequest: { status: "rejected" } } })).toBe(
			"stored_rejected",
		);
	});
});

describe("pending attempt", () => {
	const body = buildQuickLaunchBody(formWith({ prompt: "p" }), spec(), "quick-1");
	const attempt = (savedAt: number): PendingAttempt => ({
		content: fingerprintContent(body),
		id: "quick-1",
		body,
		savedAt,
	});
	const NOW = 10_000_000_000;

	test("an entry 61 minutes old is removed", () => {
		const storage = memoryStorage();
		writePending(storage, "u:1", attempt(NOW - 61 * 60_000));
		expect(readPending(storage, "u:1", NOW)).toBeNull();
		expect(storage.dump()).toEqual({});
	});

	test("another viewer's entry is removed", () => {
		const storage = memoryStorage();
		writePending(storage, "u:2", attempt(NOW));
		expect(readPending(storage, "u:1", NOW)).toBeNull();
		expect(storage.dump()).toEqual({});
	});

	test("a 59-minute entry for this viewer is returned", () => {
		const storage = memoryStorage();
		writePending(storage, "u:1", attempt(NOW - 59 * 60_000));
		expect(readPending(storage, "u:1", NOW)?.id).toBe("quick-1");
		expect(PENDING_TTL_MS).toBe(60 * 60_000);
	});

	test("an unreadable entry is removed", () => {
		const storage = memoryStorage();
		storage.setItem(quickLaunchKey("u:1"), "{nope");
		expect(readPending(storage, "u:1", NOW)).toBeNull();
		expect(storage.dump()).toEqual({});
	});

	test("the stored shape carries no acknowledgement", () => {
		const storage = memoryStorage();
		writePending(storage, "u:1", attempt(NOW));
		const stored = JSON.parse(storage.getItem(quickLaunchKey("u:1")) ?? "{}");
		expect(Object.keys(stored).sort()).toEqual(["body", "content", "id", "savedAt"]);
		expect(JSON.stringify(stored).toLowerCase()).not.toContain("ack");
	});

	test("clear and purge", () => {
		const storage = memoryStorage();
		writePending(storage, "u:1", attempt(NOW));
		writePending(storage, "u:2", attempt(NOW));
		storage.setItem("other", "keep");
		clearPending(storage, "u:1");
		expect(Object.keys(storage.dump())).toEqual([`${PENDING_KEY_PREFIX}u:2`, "other"]);
		purgeAllPending(storage);
		expect(storage.dump()).toEqual({ other: "keep" });
	});
});

describe("defaultHostId", () => {
	const hosts = [
		{ id: "a", hostName: "alpha", status: "connected", ownerUserId: "u2" },
		{ id: "b", hostName: "bravo", status: "connected", ownerUserId: "u1" },
		{ id: "c", hostName: "charlie", status: "offline", ownerUserId: "u1" },
	];
	test("prefers the viewer's host in team mode and when the mode is unknown", () => {
		expect(defaultHostId(hosts, "u1", "team").id).toBe("b");
		expect(defaultHostId(hosts, "u1", "unknown").id).toBe("b");
	});
	test("ignores ownership in solo", () => {
		expect(defaultHostId(hosts, "u1", "solo").id).toBe("a");
	});
	test("a remembered live host is kept", () => {
		expect(defaultHostId(hosts, "u1", "team", "a")).toEqual({ id: "a" });
	});
	test("a remembered host that is offline gives the fallback and a reason", () => {
		expect(defaultHostId(hosts, "u1", "team", "c")).toEqual({
			id: "b",
			reason: "charlie isn't connected now, so bravo was chosen.",
		});
	});
	test("no live host gives no id", () => {
		expect(defaultHostId([hosts[2] as (typeof hosts)[number]], "u1", "solo").id).toBeNull();
	});
	test("the label function is used for order and reasons", () => {
		const labelled = defaultHostId(hosts, null, "solo", "c", (h) => h.hostName.toUpperCase());
		expect(labelled.reason).toBe("CHARLIE isn't connected now, so ALPHA was chosen.");
	});
});

describe("firstRunLaunchOffer", () => {
	test("one live host offers; none or a failed request doesn't", () => {
		expect(firstRunLaunchOffer({ supervisors: [{ status: "connected" }] })).toBe(true);
		expect(firstRunLaunchOffer({ supervisors: [{ status: "offline" }] })).toBe(false);
		expect(firstRunLaunchOffer({ supervisors: [] })).toBe(false);
		expect(firstRunLaunchOffer({ error: new Error("x") })).toBe(false);
	});
});

describe("directorySuggestions", () => {
	test("order, labels and filtering", () => {
		const out = directorySuggestions(
			[
				{ name: "web", cwd: "/p/web" },
				{ name: "none", cwd: null },
			],
			{ label: "alpha", hostName: "alpha.local", trustedRoots: ["/p"] },
			[
				{ cwd: "/p/web", machine: "alpha.local" },
				{ cwd: "/p/other", machine: "bravo.local" },
				{ cwd: "/p/evil\u202Edir", machine: "alpha.local" },
				{ cwd: "/p/new", machine: "alpha.local" },
			],
		);
		expect(out).toEqual([
			{ value: "/p/web", label: "Project: web" },
			{ value: "/p", label: "Trusted root on alpha" },
			{ value: "/p/new", label: "Recent on alpha" },
		]);
	});
	test("at most 10 recent", () => {
		const sessions = Array.from({ length: 25 }, (_, i) => ({ cwd: `/r/${i}`, machine: "m" }));
		const out = directorySuggestions([], { label: "m", hostName: "m", trustedRoots: [] }, sessions);
		expect(out).toHaveLength(10);
	});
});

describe("previewMatchesForm", () => {
	const form = formWith({ prompt: "hello" });
	const preview = {
		normalizedTemplate: buildQuickPreviewBody(form),
		launchSpec: spec(),
	};
	test("matches the form it was built from", () => {
		expect(previewMatchesForm(preview as never, form)).toBe(true);
	});
	test("fails when a compared field differs", () => {
		expect(previewMatchesForm(preview as never, formWith({ prompt: "other" }))).toBe(false);
		expect(previewMatchesForm(preview as never, formWith({ cwd: "/x" }))).toBe(false);
		expect(
			previewMatchesForm(preview as never, formWith({ launchMode: "interactive_terminal" })),
		).toBe(false);
		expect(previewMatchesForm(preview as never, formWith({ approvalPolicy: null }))).toBe(false);
	});
});

describe("formFromBody", () => {
	test("is the inverse of buildQuickLaunchBody for every agent and mode", () => {
		const spec = { launchMode: "headless" } as unknown as LaunchSpec;
		const forms = [
			{
				...defaultQuickLaunchForm("claude_code"),
				hostId: "h1",
				cwd: "/w/a",
				prompt: "go",
				sessionName: "named",
			},
			{
				...defaultQuickLaunchForm("claude_code"),
				hostId: "h2",
				cwd: "/w/b",
				launchMode: "interactive_terminal" as const,
				approvalPolicy: null,
			},
			{
				...defaultQuickLaunchForm("codex_cli"),
				hostId: "h3",
				cwd: "/w/c",
				sandboxMode: "read-only" as const,
			},
			{
				...defaultQuickLaunchForm("codex_cli"),
				hostId: "h3",
				cwd: "/w/c",
				sandboxMode: null,
				approvalPolicy: null,
			},
		];
		for (const form of forms) {
			const body = buildQuickLaunchBody(form, spec, "quick-1");
			expect(formFromBody(body)).toEqual(form);
		}
	});
});

describe("preview warnings the quick start doesn't show", () => {
	test("the suppressed and informational lists are pinned", () => {
		expect([...QUICK_LAUNCH_SUPPRESSED_WARNINGS]).toEqual([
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
		]);
		expect([...QUICK_LAUNCH_INFO_WARNINGS]).toEqual([
			"Headless launches stream visible Claude output back into AgentPulse and exit when the task completes.",
			"Interactive launches open on the selected host's terminal, not inside AgentPulse.",
		]);
	});
});
