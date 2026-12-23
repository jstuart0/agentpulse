/**
 * The Codex observer's usage path (AGEN-164): counters only, never text; posted only once the server offers
 * `session_usage`; throttled; backed off on a refusal; never for an excluded or held session.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServerFeatures } from "./server-features.js";

const { loadState, saveState, scanRolloutFiles } = await import("./codex-observer.js");
const { createUsageSender, USAGE_POST_MIN_INTERVAL_MS } = await import("./codex-usage-sender.js");
const { createRulesWatch } = await import("./exclude-rules-watch.js");
const { createUsageState } = await import("./usage-state.js");

const FIXTURE = join(import.meta.dir, "__fixtures__/codex-usage/rollout-synthetic.jsonl");

interface Call {
	url: string;
	headers: Record<string, string>;
	body: string;
}
function harness(opts: { features?: string[]; respond?: () => Response } = {}) {
	const calls: Call[] = [];
	const respond = opts.respond ?? (() => Response.json({ ok: true, recorded: 2, retry: false }));
	const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit) => {
		calls.push({
			url: String(url),
			headers: init?.headers as Record<string, string>,
			body: String(init?.body),
		});
		return respond();
	};
	let nowMs = Date.parse("2026-12-23T11:00:00Z");
	const clock = {
		now: () => nowMs,
		advance: (ms: number) => {
			nowMs += ms;
		},
	};
	const state = createUsageState();
	state.bindServerFeatures(createServerFeatures(opts.features ?? ["session_usage"]));
	const sender = createUsageSender({
		serverUrl: "http://server.test",
		apiKey: "k",
		hostName: "box",
		fetchImpl,
		now: clock.now,
		jitter: () => 1,
	});
	const dir = mkdtempSync(join(tmpdir(), "ap-obs-usage-"));
	const file = join(dir, "rollout-2026-12-23T10-00-00-codex-usage-synth-1.jsonl");
	copyFileSync(FIXTURE, file);
	const observerState = { files: {} as Record<string, import("./codex-observer.js").FileState> };
	const run = async (extra: Record<string, unknown> = {}) => {
		await scanRolloutFiles([file], {
			state: observerState,
			callMapsByFile: new Map(),
			serverUrl: "http://server.test",
			apiKey: "k",
			fetchImpl: async () => Response.json({ ok: true }),
			homeDir: dir,
			rules: { current: () => ({ state: "none" as const, rules: [] }) },
			usage: { sender, state, now: clock.now },
			save: () => {},
			...extra,
		});
		await sender.idle();
	};
	const usageCalls = () => calls.filter((c) => c.url.endsWith("/hooks/usage"));
	return { calls, usageCalls, run, clock, state, observerState, file, dir };
}

describe("usage from a rollout", () => {
	test("one report with the per-model totals, openai accounting, counters only", async () => {
		const h = harness();
		await h.run();
		expect(h.usageCalls().length).toBe(1);
		const call = h.usageCalls()[0] as Call;
		expect(call.headers["X-AgentPulse-Origin"]).toBe("codex-observer");
		const body = JSON.parse(call.body);
		expect(body.session_id).toBe("codex-usage-synth-1");
		expect(body.usage).toMatchObject({
			v: 1,
			agent: "codex_cli",
			accounting: "openai",
			merge: "cumulative",
		});
		const byModel = Object.fromEntries(
			body.usage.models.map((m: { model: string }) => [m.model, m]),
		);
		expect(byModel["gpt-5.5"]).toMatchObject({
			input: 1000,
			cachedInput: 400,
			output: 200,
			reasoning: 50,
		});
		expect(byModel["gpt-5.5-codex"]).toMatchObject({
			input: 2400,
			cachedInput: 1300,
			output: 600,
			reasoning: 120,
		});
		expect(call.body).not.toContain("AP_SENTINEL_PROMPT_7f3a");
	});
	test("nothing is posted until the server offers session_usage", async () => {
		const h = harness({ features: [] });
		await h.run();
		expect(h.usageCalls()).toEqual([]);
		expect(h.state.rateLimitsSnapshot()?.windows.length).toBe(2);
	});
	test("an unchanged re-scan posts nothing, and a changed total waits for the 30 s spacing", async () => {
		const h = harness();
		await h.run();
		await h.run();
		expect(h.usageCalls().length).toBe(1);
		const more = `${JSON.stringify({
			timestamp: "2026-12-23T10:30:00.000Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					total_token_usage: {
						input_tokens: 9000,
						cached_input_tokens: 1300,
						output_tokens: 900,
						reasoning_output_tokens: 120,
					},
				},
			},
		})}\n`;
		const { appendFileSync } = await import("node:fs");
		appendFileSync(h.file, more);
		await h.run();
		expect(h.usageCalls().length).toBe(1);
		h.clock.advance(USAGE_POST_MIN_INTERVAL_MS + 1);
		appendFileSync(h.file, "\n");
		await h.run();
		await h.run();
		expect(h.usageCalls().length).toBe(2);
	});
	test("a turn's task_complete posts the new totals at once, inside the 30 s spacing", async () => {
		const h = harness();
		await h.run();
		const { appendFileSync } = await import("node:fs");
		const line = (payload: unknown) =>
			`${JSON.stringify({ timestamp: "2026-12-23T10:31:00.000Z", type: "event_msg", payload })}\n`;
		appendFileSync(
			h.file,
			line({
				type: "token_count",
				info: {
					total_token_usage: {
						input_tokens: 9900,
						cached_input_tokens: 1300,
						output_tokens: 1000,
						reasoning_output_tokens: 120,
						total_tokens: 10900,
					},
					last_token_usage: {
						input_tokens: 900,
						cached_input_tokens: 0,
						output_tokens: 100,
						reasoning_output_tokens: 0,
						total_tokens: 1000,
					},
					model_context_window: 272000,
				},
				rate_limits: null,
			}) + line({ type: "task_complete", turn_id: "turn-2" }),
		);
		h.clock.advance(1000);
		await h.run();
		expect(h.usageCalls().length).toBe(2);
	});
	test("the accumulator survives a state save and load", async () => {
		const h = harness();
		await h.run();
		const path = join(h.dir, "state.json");
		saveState(h.observerState, path);
		const loaded = loadState(path);
		expect(loaded.files[h.file]?.usage?.perModel["gpt-5.5"]?.input).toBe(1000);
		expect(JSON.stringify(loaded)).not.toContain("AP_SENTINEL");
	});
});

describe("refusals and exclusion", () => {
	test("a retry:true answer backs the session off 30 s, then offers the report again", async () => {
		const h = harness({ respond: () => Response.json({ ok: true, recorded: 0, retry: true }) });
		await h.run();
		h.clock.advance(20_000);
		await h.run();
		expect(h.usageCalls().length).toBe(1);
		h.clock.advance(11_000);
		await h.run();
		expect(h.usageCalls().length).toBe(2);
	});
	test("an older server answering 404 backs the session off and leaves the saved state byte-equal", async () => {
		const ok = harness();
		await ok.run();
		const older = harness({ respond: () => new Response("Not Found", { status: 404 }) });
		await older.run();
		expect(older.usageCalls().length).toBe(1);
		const strip = (st: unknown) =>
			JSON.stringify(st).replaceAll(/ap-obs-usage-[A-Za-z0-9]+/g, "DIR");
		expect(strip(older.observerState)).toBe(strip(ok.observerState));
		older.clock.advance(1000);
		await older.run();
		expect(older.usageCalls().length).toBe(1);
	});
	test("a 429 waits its Retry-After", async () => {
		const h = harness({
			respond: () => new Response("{}", { status: 429, headers: { "Retry-After": "120" } }),
		});
		await h.run();
		h.clock.advance(60_000);
		await h.run();
		expect(h.usageCalls().length).toBe(1);
		h.clock.advance(61_000);
		await h.run();
		expect(h.usageCalls().length).toBe(2);
	});
	test("a held session reads and posts no usage", async () => {
		const h = harness();
		await h.run({ isHeld: () => true });
		expect(h.usageCalls()).toEqual([]);
	});
	test("an excluded directory posts no usage and keeps none in the state", async () => {
		const h = harness();
		const home = join(h.dir, "home");
		mkdirSync(join(home, ".agentpulse"), { recursive: true });
		chmodSync(join(home, ".agentpulse"), 0o700);
		const rulesFile = join(home, ".agentpulse", "exclude");
		writeFileSync(rulesFile, "/work/synthetic\n", { mode: 0o600 });
		chmodSync(rulesFile, 0o600);
		await h.run({ rules: createRulesWatch({ home }) });
		expect(h.usageCalls()).toEqual([]);
		expect(JSON.stringify(h.observerState)).not.toContain("perModel");
	});
});

describe("structural observer", () => {
	test("usage leaves only for an enrolled thread", async () => {
		for (const [enrolled, expected] of [
			[true, 1],
			[false, 0],
		] as const) {
			const h = harness();
			await h.run({
				shape: {
					mode: "structural",
					enrollment: {
						current: () => ({ ids: new Set(enrolled ? ["codex-usage-synth-1"] : []) }),
					},
				},
			});
			expect(h.usageCalls().length).toBe(expected);
		}
	});
});
