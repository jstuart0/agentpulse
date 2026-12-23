/**
 * Structural mode (AGEN-163, D14/D17): only enrolled threads are posted, and a post carries the thread id, the
 * event name and the named structural keys, with no text and no directory. Every case uses a throwaway home
 * and an injected fetch; nothing here reaches a server or the real `~/.codex`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELIVERY_ID_HEADER } from "../../shared/hook-headers.js";
import { createEnrollmentWatch } from "./codex-enrollment.js";
import { observerOptionsFromEnv, structuralPayload } from "./codex-observer-mode.js";
import { NO_EXCLUDE_RULES } from "./codex-observer-test-support.js";
import { processRolloutFile, startCodexObserver } from "./codex-observer.js";
import { createRulesWatch } from "./exclude-rules-watch.js";

const FIXTURE_RAW = readFileSync(
	join(import.meta.dir, "__fixtures__", "codex-rollout-0.145", "rollout-sanitized.jsonl"),
	"utf8",
);
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const FIXTURE_CWD = "/workspace/example-project";
const ALLOWED_KEYS = new Set([
	"session_id",
	"hook_event_name",
	"model",
	"tool_name",
	"turn_id",
	"tool_use_id",
]);

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string) {
	const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	dirs.push(d);
	return d;
}

type Captured = { deliveryId: string; body: Record<string, unknown> };
function fakeFetch(captured: Captured[]) {
	return async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const headers = new Headers(init?.headers);
		captured.push({
			deliveryId: headers.get(DELIVERY_ID_HEADER) ?? "",
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		});
		return new Response("{}", { status: 200 });
	};
}

function enrollFile(home: string, ids: string[], mode = 0o600) {
	mkdirSync(join(home, ".agentpulse"), { recursive: true, mode: 0o700 });
	chmodSync(join(home, ".agentpulse"), 0o700);
	const file = join(home, ".agentpulse", "codex-observer-enroll");
	writeFileSync(file, `${ids.join("\n")}\n`);
	chmodSync(file, mode);
}

function setup(enrolled: "self" | string[] | null) {
	const home = tmp("ap-struct-home-");
	const dir = tmp("ap-struct-rollout-");
	const sessionId = `thread-${crypto.randomUUID()}`;
	const path = join(dir, "rollout.jsonl");
	writeFileSync(path, FIXTURE_RAW.replaceAll(PLACEHOLDER_ID, sessionId));
	if (enrolled !== null) enrollFile(home, enrolled === "self" ? [sessionId] : enrolled);
	return { home, path, sessionId, enrollment: createEnrollmentWatch({ home }) };
}
type Setup = ReturnType<typeof setup>;

async function run(
	s: Setup,
	mode: "full" | "structural",
	opts: {
		rules?: Parameters<typeof processRolloutFile>[7];
		state?: Awaited<ReturnType<typeof processRolloutFile>>;
	} = {},
) {
	const captured: Captured[] = [];
	const state = await processRolloutFile(
		s.path,
		opts.state,
		"http://x",
		null,
		new Map(),
		fakeFetch(captured),
		s.home,
		opts.rules ?? NO_EXCLUDE_RULES,
		null,
		undefined,
		{ mode, enrollment: s.enrollment },
	);
	return { captured, state };
}

describe("structural observer: what is posted", () => {
	test("(a) every body is exactly structuralPayload of the full body for the same delivery id", async () => {
		const s = setup("self");
		const full = await run(s, "full");
		const structural = await run(s, "structural");
		expect(structural.captured.length).toBeGreaterThanOrEqual(7);
		const fullById = new Map(full.captured.map((c) => [c.deliveryId, c.body]));
		for (const c of structural.captured) {
			const fullBody = fullById.get(c.deliveryId);
			expect(fullBody).toBeDefined();
			expect(c.body).toEqual(structuralPayload(fullBody as never));
		}
	});

	test("(a2) the exact key set per event, and the Stop carries the fixture's turn id", async () => {
		const s = setup("self");
		const { captured } = await run(s, "structural");
		const keysOf = (name: string) =>
			captured
				.filter((c) => c.body.hook_event_name === name)
				.map((c) => Object.keys(c.body).sort().join(","));
		// The fixture's session_meta names no model, so the only keys are the two identity ones.
		for (const k of keysOf("SessionStart")) expect(k).toBe("hook_event_name,session_id");
		for (const k of keysOf("PreToolUse")) {
			expect(k).toBe("hook_event_name,session_id,tool_name,tool_use_id");
		}
		for (const k of keysOf("PostToolUse")) {
			expect(k).toBe("hook_event_name,session_id,tool_name,tool_use_id");
		}
		const stop = captured.find((c) => c.body.hook_event_name === "Stop");
		expect(stop?.body.turn_id).toBe("turn-0001");
		expect(Object.keys(stop?.body ?? {}).sort()).toEqual([
			"hook_event_name",
			"session_id",
			"turn_id",
		]);
		for (const c of captured) {
			for (const key of Object.keys(c.body)) expect(ALLOWED_KEYS.has(key)).toBe(true);
		}
	});

	test("(b) the delivery ids are the same set as full mode's, so a switch never doubles a row", async () => {
		const s = setup("self");
		const full = await run(s, "full");
		const structural = await run(s, "structural");
		expect(structural.captured.map((c) => c.deliveryId)).toEqual(
			full.captured.map((c) => c.deliveryId),
		);
		expect(new Set(structural.captured.map((c) => c.deliveryId)).size).toBe(
			structural.captured.length,
		);
	});

	test("(b2) nothing from the fixture's text or directory is on the wire", async () => {
		const s = setup("self");
		const full = await run(s, "full");
		const { captured } = await run(s, "structural");
		const wire = JSON.stringify(captured.map((c) => c.body));
		expect(wire).not.toContain(FIXTURE_CWD);
		for (const b of full.captured) {
			for (const key of [
				"prompt",
				"cwd",
				"last_assistant_message",
				"tool_input",
				"tool_response",
			]) {
				const value = b.body[key];
				if (typeof value === "string" && value.length > 6) expect(wire).not.toContain(value);
			}
		}
	});

	test("(w0) full mode is unchanged: it still posts the full body", async () => {
		const { captured } = await run(setup(null), "full");
		expect(captured.some((c) => "cwd" in c.body)).toBe(true);
		expect(captured.some((c) => "prompt" in c.body)).toBe(true);
	});
});

describe("structural observer: who is posted", () => {
	test("(c) a thread nobody enrolled posts nothing, but the offset still advances", async () => {
		const { captured, state } = await run(setup(["someone-else-entirely"]), "structural");
		expect(captured).toHaveLength(0);
		expect(state.offset).toBeGreaterThan(0);
	});

	test("(d) no enrollment file posts nothing", async () => {
		const { captured, state } = await run(setup(null), "structural");
		expect(captured).toHaveLength(0);
		expect(state.offset).toBeGreaterThan(0);
	});

	test("(d2) an untrusted enrollment file (group-writable) posts nothing", async () => {
		const s = setup("self");
		chmodSync(join(s.home, ".agentpulse", "codex-observer-enroll"), 0o660);
		expect((await run(s, "structural")).captured).toHaveLength(0);
	});

	test("(e) exclusion beats enrollment: an enrolled thread whose directory is excluded posts nothing", async () => {
		const s = setup("self");
		const file = join(s.home, ".agentpulse", "exclude");
		writeFileSync(file, `${FIXTURE_CWD}\n`);
		chmodSync(file, 0o600);
		const rules = createRulesWatch({ home: s.home });
		const { captured } = await run(s, "structural", { rules });
		expect(captured).toHaveLength(0);
		// The control: the same enrollment with no rule posts.
		const free = setup("self");
		expect((await run(free, "structural")).captured.length).toBeGreaterThan(0);
	});

	test("(f) enrolling and un-enrolling mid-run takes effect on the next pass, and the lines between are not replayed", async () => {
		const s = setup(["not-this-one"]);
		const lines = FIXTURE_RAW.replaceAll(PLACEHOLDER_ID, s.sessionId)
			.split("\n")
			.filter((l) => l.length > 0);
		const third = Math.floor(lines.length / 3);
		writeFileSync(s.path, `${lines.slice(0, third).join("\n")}\n`);
		const first = await run(s, "structural");
		expect(first.captured).toHaveLength(0);

		enrollFile(s.home, [s.sessionId]);
		appendFileSync(s.path, `${lines.slice(third, 2 * third).join("\n")}\n`);
		const second = await run(s, "structural", { state: first.state });
		const secondCount = second.captured.length;

		enrollFile(s.home, ["not-this-one"]);
		appendFileSync(s.path, `${lines.slice(2 * third).join("\n")}\n`);
		const third_ = await run(s, "structural", { state: second.state });
		expect(third_.captured).toHaveLength(0);

		// What the first pass read while nobody was enrolled was never posted afterwards.
		const full = await run(setup(null), "full");
		expect(secondCount).toBeLessThan(full.captured.length);
	});
});

describe("structural observer: the Codex home and the wiring", () => {
	function codexWorld() {
		const home = tmp("ap-struct-w-home-");
		const codexHome = tmp("ap-struct-w-codex-");
		const now = new Date();
		const day = [
			String(now.getFullYear()),
			String(now.getMonth() + 1).padStart(2, "0"),
			String(now.getDate()).padStart(2, "0"),
		];
		const put = (root: string, sessionId: string) => {
			const dir = join(root, "sessions", ...day);
			mkdirSync(dir, { recursive: true });
			const stamp = `${day[0]}-${day[1]}-${day[2]}T10-00-00`;
			writeFileSync(
				join(dir, `rollout-${stamp}-${sessionId}.jsonl`),
				FIXTURE_RAW.replaceAll(PLACEHOLDER_ID, sessionId),
			);
		};
		return { home, codexHome, put };
	}

	test("(h) the CODEX_HOME scan root is read and ~/.codex is not", async () => {
		const w = codexWorld();
		const inCodexHome = `thread-${crypto.randomUUID()}`;
		const inDefault = `thread-${crypto.randomUUID()}`;
		w.put(w.codexHome, inCodexHome);
		w.put(join(w.home, ".codex"), inDefault);
		enrollFile(w.home, [inCodexHome, inDefault]);
		const captured: Captured[] = [];
		await startCodexObserver({
			serverUrl: "http://x",
			apiKey: null,
			observer: observerOptionsFromEnv(
				{ AGENTPULSE_CODEX_OBSERVER: "structural", CODEX_HOME: w.codexHome },
				w.home,
				() => {},
			),
			rules: NO_EXCLUDE_RULES,
			stateFile: join(w.home, "state.json"),
			fetchImpl: fakeFetch(captured),
			scanIntervalMs: 3_600_000,
		});
		const ids = new Set(captured.map((c) => c.body.session_id));
		expect(ids).toEqual(new Set([inCodexHome]));
	});

	test("(h2) a relative CODEX_HOME is ignored and ~/.codex is read", async () => {
		const w = codexWorld();
		const inDefault = `thread-${crypto.randomUUID()}`;
		w.put(join(w.home, ".codex"), inDefault);
		enrollFile(w.home, [inDefault]);
		const captured: Captured[] = [];
		await startCodexObserver({
			serverUrl: "http://x",
			apiKey: null,
			observer: observerOptionsFromEnv(
				{ AGENTPULSE_CODEX_OBSERVER: "structural", CODEX_HOME: "relative/dir" },
				w.home,
				() => {},
			),
			rules: NO_EXCLUDE_RULES,
			stateFile: join(w.home, "state.json"),
			fetchImpl: fakeFetch(captured),
			scanIntervalMs: 3_600_000,
		});
		expect(new Set(captured.map((c) => c.body.session_id))).toEqual(new Set([inDefault]));
	});

	test("(w) real wiring: structural options, an enrolled and an unenrolled thread, structural bodies only", async () => {
		const w = codexWorld();
		const enrolled = `thread-${crypto.randomUUID()}`;
		const other = `thread-${crypto.randomUUID()}`;
		w.put(join(w.home, ".codex"), enrolled);
		w.put(join(w.home, ".codex"), other);
		enrollFile(w.home, [enrolled]);
		const captured: Captured[] = [];
		await startCodexObserver({
			serverUrl: "http://x",
			apiKey: null,
			observer: observerOptionsFromEnv(
				{ AGENTPULSE_CODEX_OBSERVER: "structural" },
				w.home,
				() => {},
			),
			rules: NO_EXCLUDE_RULES,
			stateFile: join(w.home, "state.json"),
			fetchImpl: fakeFetch(captured),
			scanIntervalMs: 3_600_000,
		});
		expect(captured.length).toBeGreaterThanOrEqual(7);
		expect(new Set(captured.map((c) => c.body.session_id))).toEqual(new Set([enrolled]));
		for (const c of captured) {
			for (const key of Object.keys(c.body)) expect(ALLOWED_KEYS.has(key)).toBe(true);
		}
	});

	test("(w2) mode off starts nothing", async () => {
		const w = codexWorld();
		w.put(join(w.home, ".codex"), `thread-${crypto.randomUUID()}`);
		const captured: Captured[] = [];
		await startCodexObserver({
			serverUrl: "http://x",
			apiKey: null,
			observer: observerOptionsFromEnv({ AGENTPULSE_CODEX_OBSERVER: "off" }, w.home, () => {}),
			rules: NO_EXCLUDE_RULES,
			stateFile: join(w.home, "state.json"),
			fetchImpl: fakeFetch(captured),
			scanIntervalMs: 3_600_000,
		});
		expect(captured).toHaveLength(0);
	});
});

describe("structuralPayload", () => {
	const base = { session_id: "s", hook_event_name: "PreToolUse", cwd: "/secret", prompt: "hi" };

	test("(g) keys outside the list are never copied", () => {
		const out = structuralPayload({ ...base, tool_name: "shell" } as never);
		expect(Object.keys(out).sort()).toEqual(["hook_event_name", "session_id", "tool_name"]);
	});

	test("(L3) a tool or model outside the allowlist becomes other", () => {
		expect(
			structuralPayload({ ...base, tool_name: "mcp__acme_billing__q" } as never).tool_name,
		).toBe("other");
		expect(structuralPayload({ ...base, tool_name: "rm -rf /home/me" } as never).tool_name).toBe(
			"other",
		);
		expect(structuralPayload({ ...base, tool_name: "exec_command" } as never).tool_name).toBe(
			"exec_command",
		);
		const start = { ...base, hook_event_name: "SessionStart" };
		expect(structuralPayload({ ...start, model: "ft:gpt-4o:acme:x" } as never).model).toBe("other");
		expect(structuralPayload({ ...start, model: "my-private-finetune" } as never).model).toBe(
			"other",
		);
		for (const known of [
			"gpt-5",
			"gpt-5-codex",
			"gpt-4.1-mini",
			"o3",
			"o4-mini",
			"codex-mini-latest",
		]) {
			expect(structuralPayload({ ...start, model: known } as never).model).toBe(known);
		}
	});

	test("(i) ids outside the grammar are dropped, and a model only on SessionStart", () => {
		const out = structuralPayload({
			...base,
			turn_id: "has space",
			tool_use_id: "call_1#2",
			model: "gpt-5",
		} as never);
		expect(out.turn_id).toBeUndefined();
		expect(out.tool_use_id).toBe("call_1#2");
		expect(out.model).toBeUndefined();
		expect(
			structuralPayload({ ...base, hook_event_name: "SessionStart", model: "gpt-5" } as never)
				.model,
		).toBe("gpt-5");
	});
});
