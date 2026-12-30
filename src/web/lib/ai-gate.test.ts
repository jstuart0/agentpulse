import { describe, expect, test } from "bun:test";
import {
	type AiGate,
	type AiGateInput,
	type AiPage,
	SETTINGS_AI_PATH,
	SETTINGS_LABS_PATH,
	aiGate,
	aiNotice,
	aiPageView,
} from "./ai-gate.js";

const PAGES: AiPage[] = ["ask", "inbox", "digest", "analysis"];
const on = { build: true, runtime: true, killSwitch: false };
const base: AiGateInput = { status: on, canTurnOn: true, labsOn: true, aiPanelVisible: true };
const gateFor = (over: Partial<AiGateInput>) => aiGate({ ...base, ...over });

describe("aiGate: the state, from the two reads", () => {
	const cases: Array<{ name: string; over: Partial<AiGateInput>; kind: AiGate["kind"] }> = [
		{ name: "status not read yet", over: { status: null }, kind: "unknown" },
		{
			name: "status read failed and nothing held",
			over: { status: null, statusFailed: true },
			kind: "unavailable",
		},
		{ name: "AI on", over: {}, kind: "ready" },
		{
			name: "not built",
			over: { status: { build: false, runtime: false, killSwitch: false } },
			kind: "not_built",
		},
		{
			name: "not built wins over a stale runtime flag",
			over: { status: { build: false, runtime: true, killSwitch: true } },
			kind: "not_built",
		},
		{
			name: "built, switched off",
			over: { status: { build: true, runtime: false, killSwitch: false } },
			kind: "off",
		},
		{
			name: "off wins over the kill switch",
			over: { status: { build: true, runtime: false, killSwitch: true } },
			kind: "off",
		},
		{
			name: "kill switch",
			over: { status: { build: true, runtime: true, killSwitch: true } },
			kind: "paused",
		},
		{ name: "the page's Labs flag off", over: { labsOn: false }, kind: "labs_off" },
		{
			name: "AI off beats the Labs flag (say the bigger thing first)",
			over: { labsOn: false, status: { build: true, runtime: false, killSwitch: false } },
			kind: "off",
		},
	];
	for (const c of cases) test(c.name, () => expect(gateFor(c.over).kind).toBe(c.kind));

	test("recovery: paused, then resumed, reads ready again", () => {
		const paused = gateFor({ status: { build: true, runtime: true, killSwitch: true } });
		const resumed = gateFor({ status: on });
		expect([paused.kind, resumed.kind]).toEqual(["paused", "ready"]);
	});
});

describe("aiPageView: what each page may still draw", () => {
	const gates: Array<[string, AiGate]> = [
		["unknown", { kind: "unknown" }],
		["ready", { kind: "ready" }],
		["not_built", { kind: "not_built", canTurnOn: true }],
		["unavailable", { kind: "unavailable" }],
		["off", { kind: "off", canTurnOn: true, settingsPath: SETTINGS_AI_PATH }],
		["paused", { kind: "paused", canTurnOn: true, settingsPath: SETTINGS_AI_PATH }],
		["labs_off", { kind: "labs_off", canTurnOn: true }],
	];
	// page x gate -> [content, interactive, banner]
	const expected: Record<string, Record<AiPage, [boolean, boolean, boolean]>> = {
		unknown: Object.fromEntries(PAGES.map((p) => [p, [false, false, false]])) as never,
		unavailable: Object.fromEntries(PAGES.map((p) => [p, [false, false, false]])) as never,
		ready: Object.fromEntries(PAGES.map((p) => [p, [true, true, false]])) as never,
		not_built: Object.fromEntries(PAGES.map((p) => [p, [false, false, false]])) as never,
		off: {
			ask: [false, false, false],
			inbox: [true, false, true],
			digest: [true, false, true],
			analysis: [true, false, true],
		},
		labs_off: Object.fromEntries(PAGES.map((p) => [p, [false, false, false]])) as never,
		paused: {
			ask: [false, false, false],
			inbox: [true, false, true],
			digest: [true, false, true],
			analysis: [true, false, true],
		},
	};
	for (const [name, gate] of gates) {
		for (const page of PAGES) {
			test(`${page} while ${name}`, () => {
				const v = aiPageView(page, gate);
				expect([v.content, v.interactive, v.banner]).toEqual(expected[name]?.[page] as never);
			});
		}
	}
});

describe("aiNotice: the words", () => {
	test("ready and unknown say nothing", () => {
		for (const page of PAGES) {
			expect(aiNotice(page, { kind: "ready" })).toBeNull();
			expect(aiNotice(page, { kind: "unknown" })).toBeNull();
		}
	});

	test("a failed status read is a neutral, retryable notice with no raw code", () => {
		for (const page of PAGES) {
			const n = aiNotice(page, { kind: "unavailable" });
			expect(n?.title).toBe("Couldn't check whether AI is on.");
			expect(n?.retry).toBe(true);
			expect(JSON.stringify(n)).not.toMatch(/ai_disabled|ai_paused/);
		}
	});

	test("not built: someone who can't act is told to ask whoever runs the server, with no variable names", () => {
		for (const page of PAGES) {
			const n = aiNotice(page, { kind: "not_built", canTurnOn: false });
			expect(n?.body).toContain("Ask whoever runs this server to set it up.");
			expect(n?.body).not.toContain("AGENTPULSE_");
		}
	});

	test("off with the AI panel behind Labs: the words say Labs first, then AI", () => {
		for (const page of PAGES) {
			const n = aiNotice(page, { kind: "off", canTurnOn: true, settingsPath: SETTINGS_LABS_PATH });
			expect(n?.body).toContain("Turn on the AI panel in Labs, then turn AI on.");
			expect(n?.action).toEqual({ label: "Open Labs", to: SETTINGS_LABS_PATH });
			const open = aiNotice(page, { kind: "off", canTurnOn: true, settingsPath: SETTINGS_AI_PATH });
			expect(open?.body).toContain("Turn AI on in Settings");
		}
	});

	test("not built names both variables the build gate needs, and links the docs, for every page", () => {
		for (const page of PAGES) {
			const n = aiNotice(page, { kind: "not_built", canTurnOn: true });
			expect(n?.title).toBe("AI isn't set up on this server.");
			expect(n?.body).toContain("AGENTPULSE_AI_ENABLED=true");
			expect(n?.body).toContain("AGENTPULSE_SECRETS_KEY");
			expect(n?.docs?.href).toStartWith("https://");
			expect(n?.action).toBeUndefined();
		}
	});

	test("off: an admin gets a Settings link (Labs first when the AI panel is gated); a member is told to ask", () => {
		for (const page of PAGES) {
			const admin = aiNotice(page, {
				kind: "off",
				canTurnOn: true,
				settingsPath: SETTINGS_AI_PATH,
			});
			expect(admin?.action?.to).toBe(SETTINGS_AI_PATH);
			const gated = aiNotice(
				page,
				gateFor({
					status: { build: true, runtime: false, killSwitch: false },
					aiPanelVisible: false,
				}),
			);
			expect(gated?.action?.to).toBe(SETTINGS_LABS_PATH);
			const member = aiNotice(
				page,
				gateFor({ status: { build: true, runtime: false, killSwitch: false }, canTurnOn: false }),
			);
			expect(member?.action).toBeUndefined();
			expect(member?.body).toContain("Ask an admin to turn it on");
		}
	});

	test("paused: Ask promises no thread list; the others say stored content stays; both offer Retry", () => {
		const ask = aiNotice("ask", {
			kind: "paused",
			canTurnOn: true,
			settingsPath: SETTINGS_AI_PATH,
		});
		expect(ask?.title).toBe("Ask is paused; your conversations come back when it resumes.");
		expect(`${ask?.title} ${ask?.body}`).not.toMatch(/thread|list|history/i);
		expect(ask?.retry).toBe(true);
		for (const page of ["inbox", "digest", "analysis"] as const) {
			const n = aiNotice(page, {
				kind: "paused",
				canTurnOn: false,
				settingsPath: SETTINGS_AI_PATH,
			});
			expect(n?.title).toBe("New AI work is paused.");
			expect(n?.body).toContain("still shown");
			expect(n?.retry).toBe(true);
			expect(n?.action).toBeUndefined();
		}
	});

	test("Ask's Labs flag: a link for an admin, an ask for a member", () => {
		expect(aiNotice("ask", { kind: "labs_off", canTurnOn: true })?.action?.to).toBe(
			SETTINGS_LABS_PATH,
		);
		expect(aiNotice("ask", { kind: "labs_off", canTurnOn: false })?.action).toBeUndefined();
	});

	test("no notice carries a raw error code", () => {
		const kinds: AiGate[] = [
			{ kind: "not_built", canTurnOn: true },
			{ kind: "unavailable" },
			{ kind: "off", canTurnOn: true, settingsPath: SETTINGS_AI_PATH },
			{ kind: "paused", canTurnOn: true, settingsPath: SETTINGS_AI_PATH },
			{ kind: "labs_off", canTurnOn: true },
		];
		for (const page of PAGES)
			for (const gate of kinds)
				expect(JSON.stringify(aiNotice(page, gate))).not.toMatch(/ai_disabled|ai_paused/);
	});
});
