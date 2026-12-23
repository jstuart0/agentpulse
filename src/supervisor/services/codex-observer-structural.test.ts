/**
 * Structural mode (AGEN-163, D14/D17): only enrolled threads are posted, and a post carries the thread id, the
 * event name and the named structural keys, with no text and no directory.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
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
import { createEnrollmentWatch } from "./codex-enrollment.js";
import { NO_EXCLUDE_RULES } from "./codex-observer-test-support.js";
import { processRolloutFile, structuralPayload } from "./codex-observer.js";

const FIXTURE_RAW = readFileSync(
	join(import.meta.dir, "__fixtures__", "codex-rollout-0.145", "rollout-sanitized.jsonl"),
	"utf8",
);
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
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

type Captured = { body: Record<string, unknown> };
function fakeFetch(captured: Captured[]) {
	return async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		captured.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> });
		return new Response("{}", { status: 200 });
	};
}

function setup(enrolled: string[] | null) {
	const home = tmp("ap-struct-home-");
	const dir = tmp("ap-struct-rollout-");
	const sessionId = `thread-${crypto.randomUUID()}`;
	const path = join(dir, "rollout.jsonl");
	writeFileSync(path, FIXTURE_RAW.replaceAll(PLACEHOLDER_ID, sessionId));
	if (enrolled !== null) {
		mkdirSync(join(home, ".agentpulse"), { recursive: true, mode: 0o700 });
		const file = join(home, ".agentpulse", "codex-observer-enroll");
		writeFileSync(file, `${enrolled.map((e) => e.replace("THREAD", sessionId)).join("\n")}\n`);
		chmodSync(file, 0o600);
	}
	return { home, path, sessionId, enrollment: createEnrollmentWatch({ home }) };
}

async function run(s: ReturnType<typeof setup>, mode: "full" | "structural") {
	const captured: Captured[] = [];
	const state = await processRolloutFile(
		s.path,
		undefined,
		"http://x",
		null,
		new Map(),
		fakeFetch(captured),
		s.home,
		NO_EXCLUDE_RULES,
		null,
		undefined,
		{ mode, enrollment: s.enrollment },
	);
	return { captured, state };
}

describe("structural observer", () => {
	test("(a) an enrolled thread posts the same events as full mode, with only structural keys", async () => {
		const s = setup(["THREAD"]);
		const full = await run(setup(null), "full");
		const { captured } = await run(s, "structural");
		expect(captured.map((c) => c.body.hook_event_name)).toEqual(
			full.captured.map((c) => c.body.hook_event_name),
		);
		expect(captured.length).toBeGreaterThanOrEqual(7);
		for (const c of captured) {
			for (const key of Object.keys(c.body)) expect(ALLOWED_KEYS.has(key)).toBe(true);
			expect(c.body.session_id).toBe(s.sessionId);
		}
	});

	test("(b) no cwd, prompt text, transcript path or tool payload leaves", async () => {
		const s = setup(["THREAD"]);
		const { captured } = await run(s, "structural");
		const wire = JSON.stringify(captured.map((c) => c.body));
		for (const word of [
			"cwd",
			"prompt",
			"transcript_path",
			"tool_input",
			"tool_response",
			"last_assistant",
		]) {
			expect(wire).not.toContain(`"${word}"`);
		}
	});

	test("(c) a thread nobody enrolled posts nothing, but the offset still advances", async () => {
		const s = setup(["someone-else-entirely"]);
		const { captured, state } = await run(s, "structural");
		expect(captured).toHaveLength(0);
		expect(state.offset).toBeGreaterThan(0);
	});

	test("(d) no enrollment file posts nothing", async () => {
		const { captured, state } = await run(setup(null), "structural");
		expect(captured).toHaveLength(0);
		expect(state.offset).toBeGreaterThan(0);
	});

	test("(e) an untrusted enrollment file (group-writable) posts nothing", async () => {
		const s = setup(["THREAD"]);
		chmodSync(join(s.home, ".agentpulse", "codex-observer-enroll"), 0o660);
		const { captured } = await run(s, "structural");
		expect(captured).toHaveLength(0);
	});

	test("(f) only SessionStart carries a model", async () => {
		const s = setup(["THREAD"]);
		const { captured } = await run(s, "structural");
		for (const c of captured) {
			if (c.body.hook_event_name !== "SessionStart") expect("model" in c.body).toBe(false);
		}
	});

	test("(w) full mode is unchanged: it still posts the full body", async () => {
		const { captured } = await run(setup(null), "full");
		expect(captured.some((c) => "cwd" in c.body || "prompt" in c.body)).toBe(true);
	});
});

describe("structuralPayload", () => {
	const base = { session_id: "s", hook_event_name: "PreToolUse", cwd: "/secret", prompt: "hi" };

	test("(g) keys outside the list are never copied", () => {
		const out = structuralPayload({ ...base, tool_name: "shell" } as never);
		expect(Object.keys(out).sort()).toEqual(["hook_event_name", "session_id", "tool_name"]);
	});

	test("(h) a tool name outside the grammar becomes unknown_tool", () => {
		expect(structuralPayload({ ...base, tool_name: "rm -rf /home/me" } as never).tool_name).toBe(
			"unknown_tool",
		);
		expect(structuralPayload({ ...base, tool_name: "mcp__srv__tool" } as never).tool_name).toBe(
			"mcp__srv__tool",
		);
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
		const start = structuralPayload({
			...base,
			hook_event_name: "SessionStart",
			model: "gpt-5",
		} as never);
		expect(start.model).toBe("gpt-5");
		expect(
			structuralPayload({ ...base, hook_event_name: "SessionStart", model: "bad model!" } as never)
				.model,
		).toBeUndefined();
	});
});
