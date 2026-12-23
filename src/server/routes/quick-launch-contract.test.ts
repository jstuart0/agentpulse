/**
 * The exact bodies the New session dialog sends (built by src/shared/quick-launch.ts) against the real
 * routes: the privileges that reach the stored row, the host verdicts the dialog renders, and a repeated
 * Start that can't make a second launch.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import {
	QUICK_LAUNCH_INFO_WARNINGS,
	QUICK_LAUNCH_SUPPRESSED_WARNINGS,
	type QuickLaunchForm,
	buildQuickLaunchBody,
	buildQuickPreviewBody,
	defaultQuickLaunchForm,
} from "../../shared/quick-launch.js";
import type { LaunchSpec, TemplatePreview } from "../../shared/types.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import { seedLaunchHost } from "../test-utils/launch-hosts.js";
import { clearInstanceSettings, seedKey } from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { launchRequests, sessions, supervisors } = await import("../db/schema/index.js");
const { app } = await import("../app.js");

const originalDisableAuth = config.disableAuth;
beforeAll(async () => {
	await initializeDatabase();
});
afterAll(() => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
});

async function reset() {
	(config as Record<string, unknown>).disableAuth = false;
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(launchRequests);
	await getDb().delete(supervisors);
}
beforeEach(async () => {
	await reset();
	await seedLaunchHost({ id: "ql-host" });
	await seedLaunchHost({ id: "ql-old", features: [] });
	await seedLaunchHost({ id: "ql-off", status: "offline" });
	const { key } = await seedKey("ql-contract", ["manage"]);
	headers = new Headers({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" });
});
afterEach(reset);

let headers = new Headers();
const post = (path: string, body: unknown) =>
	app.request(`/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) });

function formOf(over: Partial<QuickLaunchForm> = {}): QuickLaunchForm {
	return {
		...defaultQuickLaunchForm("claude_code"),
		hostId: "ql-host",
		cwd: "/tmp/ql/project",
		prompt: "fix the build",
		...over,
	};
}

async function previewOf(form: QuickLaunchForm) {
	const res = await post("/templates/preview", buildQuickPreviewBody(form));
	expect(res.status).toBe(200);
	return (await res.json()) as TemplatePreview;
}

const rows = () => getDb().select().from(launchRequests);

describe("the quick start's warning filter covers what the server says", () => {
	test("every default-form preview warning is either suppressed or informational", async () => {
		const known = new Set([...QUICK_LAUNCH_SUPPRESSED_WARNINGS, ...QUICK_LAUNCH_INFO_WARNINGS]);
		const seen = new Set<string>();
		for (const form of [
			formOf(),
			{
				...formOf(),
				agentType: "codex_cli" as const,
				launchMode: "managed_codex" as const,
				sandboxMode: "workspace-write" as const,
			},
			{ ...formOf(), approvalPolicy: null },
			{ ...formOf(), launchMode: "interactive_terminal" as const },
		]) {
			const preview = await previewOf(form);
			for (const w of preview.warnings) seen.add(w);
			const row = preview.hostCompatibility.find((h) => h.supervisorId === "ql-host");
			for (const w of row?.warnings ?? []) seen.add(w);
		}
		// Kept on purpose: the agent-default note (the person chose it) and the host's own terminal limit.
		const keptOnPurpose = (w: string) =>
			w.startsWith("No explicit approval policy") ||
			w === "AgentPulse cannot yet hand prompts back into the live terminal on this host.";
		const unknown = [...seen].filter((w) => !known.has(w) && !keptOnPurpose(w));
		expect(unknown).toEqual([]);
		// positive control: the server really does say the sentences the lists name
		expect(seen.has("Base instructions are empty.")).toBe(true);
	});
});

describe("the defaults round-trip", () => {
	test("headless Claude: the preview's host row is ok and carries the no-approver warning; the stored row has the defaults", async () => {
		const form = formOf();
		const preview = await previewOf(form);
		const row = preview.hostCompatibility.find((h) => h.supervisorId === "ql-host");
		expect(row?.ok).toBe(true);
		expect(row?.warnings.some((w) => w.includes("nobody to approve tool calls"))).toBe(true);
		expect(preview.effectivePrivileges?.sandboxMode.permissive).toBe(true);

		const res = await post("/launches", buildQuickLaunchBody(form, preview.launchSpec, "quick-a"));
		expect(res.status).toBe(201);
		const [stored] = await rows();
		expect(stored?.approvalPolicy).toBe("untrusted");
		expect(stored?.sandboxMode).toBeNull();
		expect(stored?.env).toEqual({});
		expect(stored?.model).toBeNull();
		expect(stored?.baseInstructions).toBe("");
		expect(stored?.taskPrompt).toBe("fix the build");
		expect(stored?.requestedSupervisorId).toBe("ql-host");
		const cliArgs = (stored?.launchSpec as unknown as LaunchSpec).providerConfig.cliArgs;
		const at = cliArgs.indexOf("--permission-mode");
		expect(cliArgs.slice(at, at + 2)).toEqual(["--permission-mode", "default"]);
	});

	test("Codex: workspace-write and untrusted reach the stored row", async () => {
		const form = formOf({
			...defaultQuickLaunchForm("codex_cli"),
			hostId: "ql-host",
			cwd: "/tmp/ql/c",
		});
		const preview = await previewOf(form);
		const res = await post("/launches", buildQuickLaunchBody(form, preview.launchSpec, "quick-c"));
		expect(res.status).toBe(201);
		const [stored] = await rows();
		expect(stored?.approvalPolicy).toBe("untrusted");
		expect(stored?.sandboxMode).toBe("workspace-write");
		expect(stored?.requestedLaunchMode).toBe("managed_codex");
	});
});

describe("a repeated Start makes one launch", () => {
	test("a repeat is a 200 replay; a re-preview's body (new preview id) with the same key replays too", async () => {
		const form = formOf();
		const first = await previewOf(form);
		const created = await post(
			"/launches",
			buildQuickLaunchBody(form, first.launchSpec, "quick-r"),
		);
		expect(created.status).toBe(201);
		const again = await post("/launches", buildQuickLaunchBody(form, first.launchSpec, "quick-r"));
		expect(again.status).toBe(200);
		expect(((await again.json()) as { idempotentReplay?: boolean }).idempotentReplay).toBe(true);

		const second = await previewOf(form);
		expect(second.launchSpec.launchCorrelationId).not.toBe(first.launchSpec.launchCorrelationId);
		const replay = await post(
			"/launches",
			buildQuickLaunchBody(form, second.launchSpec, "quick-r"),
		);
		expect(replay.status).toBe(200);
		expect(await rows()).toHaveLength(1);
	});

	test("a changed prompt under the same key is a 409", async () => {
		const form = formOf();
		const preview = await previewOf(form);
		expect(
			(await post("/launches", buildQuickLaunchBody(form, preview.launchSpec, "quick-k"))).status,
		).toBe(201);
		const changed = formOf({ prompt: "something else" });
		const changedPreview = await previewOf(changed);
		const res = await post(
			"/launches",
			buildQuickLaunchBody(changed, changedPreview.launchSpec, "quick-k"),
		);
		expect(res.status).toBe(409);
		expect(await rows()).toHaveLength(1);
	});

	test("a rejected launch is a 200 stored row; the corrected request under a new key is a 201", async () => {
		const outside = formOf({ cwd: "/etc/elsewhere" });
		const preview = await previewOf(outside);
		const rejected = await post(
			"/launches",
			buildQuickLaunchBody(outside, preview.launchSpec, "quick-x"),
		);
		expect(rejected.status).toBe(200);
		expect(
			((await rejected.json()) as { launchRequest: { status: string } }).launchRequest.status,
		).toBe("rejected");

		const fixed = formOf();
		const fixedPreview = await previewOf(fixed);
		const sameKey = await post(
			"/launches",
			buildQuickLaunchBody(fixed, fixedPreview.launchSpec, "quick-x"),
		);
		expect(sameKey.status).toBe(409);
		const newKey = await post(
			"/launches",
			buildQuickLaunchBody(fixed, fixedPreview.launchSpec, "quick-y"),
		);
		expect(newKey.status).toBe(201);
	});

	test("a host that isn't connected is a 400 and writes nothing", async () => {
		const form = formOf({ hostId: "ql-off" });
		const preview = await previewOf(form);
		const res = await post("/launches", buildQuickLaunchBody(form, preview.launchSpec, "quick-o"));
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("Selected host is not connected.");
		expect(await rows()).toHaveLength(0);
	});
});

describe("an older supervisor", () => {
	test("explicit privileges are refused with the update words; Agent default (null) is ok", async () => {
		const explicit = formOf({ hostId: "ql-old" });
		const refused = await previewOf(explicit);
		const row = refused.hostCompatibility.find((h) => h.supervisorId === "ql-old");
		expect(row?.ok).toBe(false);
		expect(row?.errors.join(" ")).toContain("older supervisor");

		const own = formOf({ hostId: "ql-old", approvalPolicy: null, sandboxMode: null });
		const preview = await previewOf(own);
		expect(preview.hostCompatibility.find((h) => h.supervisorId === "ql-old")?.ok).toBe(true);
		const res = await post("/launches", buildQuickLaunchBody(own, preview.launchSpec, "quick-old"));
		expect(res.status).toBe(201);
	});

	test("the string 'default' is still refused, which is why the dialog sends null", async () => {
		const body = {
			...buildQuickPreviewBody(formOf({ hostId: "ql-old" })),
			approvalPolicy: "default",
		};
		const res = await post("/templates/preview", body);
		const preview = (await res.json()) as TemplatePreview;
		expect(preview.hostCompatibility.find((h) => h.supervisorId === "ql-old")?.ok).toBe(false);
	});
});

describe("the correlation id", () => {
	test("one naming an existing session gets a fresh server id", async () => {
		const sessionId = crypto.randomUUID();
		await getDb()
			.insert(sessions)
			.values({ sessionId, agentType: "claude_code", cwd: "/tmp/ql/x" });
		const form = formOf();
		const preview = await previewOf(form);
		const spec = { ...preview.launchSpec, launchCorrelationId: sessionId };
		const res = await post("/launches", buildQuickLaunchBody(form, spec, "quick-sq"));
		expect(res.status).toBe(201);
		const [stored] = await rows();
		expect(stored?.launchCorrelationId).not.toBe(sessionId);
		await getDb().delete(sessions);
	});
});
