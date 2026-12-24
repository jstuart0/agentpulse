/**
 * A usage report that fails, hangs or throws never changes how a turn or a prompt ends (AGEN-164). Paths: the
 * stream runtime's result handling and the headless run's completion. Managed Codex reports no usage in this
 * release (deferred), so it has no path here. Population floor: 2 paths x 5 kinds + 1 = 11 cases.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { UsageRouteBody } from "../../shared/agent-usage.js";
import { type Harness, createHarness } from "../test-utils/claude-stream-harness.js";
import { INIT } from "../test-utils/claude-stream-harness.js";
import { disposeAllHeadlessRuntimes, streamHeadlessClaude } from "./claude-headless.js";
import { _resetClaudeStreamForTest, disposeAllClaudeStreamRuntimes } from "./claude-stream.js";

type Kind = "404" | "429" | "500" | "no answer" | "parse throw";
const KINDS: Kind[] = ["404", "429", "500", "no answer", "parse throw"];
const cases: string[] = [];

/** What the gate's lane does with a failed send: the promise rejects (or never settles), or the call throws. */
function failing(kind: Kind, calls: UsageRouteBody[]): (body: UsageRouteBody) => Promise<void> {
	return (body) => {
		calls.push(body);
		if (kind === "parse throw") throw new Error("could not build the report");
		if (kind === "no answer") return new Promise<void>(() => {});
		return Promise.reject(new Error(`Supervisor request failed: ${kind}`));
	};
}

const RESULT_FRAME = {
	type: "result",
	subtype: "success",
	is_error: false,
	terminal_reason: "completed",
	modelUsage: {
		"claude-haiku-5-5": { inputTokens: 4, outputTokens: 9, cacheReadInputTokens: 1 },
	},
};

function fakeProc(lines: string[]) {
	const enc = new TextEncoder();
	const stream = (ls: string[]) =>
		new ReadableStream<Uint8Array>({
			start(c) {
				for (const l of ls) c.enqueue(enc.encode(`${l}\n`));
				c.close();
			},
		});
	return {
		pid: 4343,
		stdout: stream(lines),
		stderr: stream([]),
		exited: Promise.resolve(0),
		kill() {},
		// biome-ignore lint/suspicious/noExplicitAny: the fake needs only the fields the stream reads
	} as any;
}
function meta() {
	return {
		mode: "headless" as const,
		command: [],
		resolvedExecutable: "claude",
		startedAt: new Date().toISOString(),
		executionState: "running" as const,
		output: { assistantPreview: "", stderrPreview: "", activity: [], rawEventCount: 0 },
	};
}

async function runHeadless(reportUsage: (b: UsageRouteBody) => Promise<void>) {
	const events: string[] = [];
	const progress: string[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (r: unknown) => unhandled.push(r);
	process.on("unhandledRejection", onUnhandled);
	try {
		const result = await streamHeadlessClaude({
			sessionId: "contain-headless",
			usageRunKey: "act-contain",
			cwd: "/tmp",
			model: null,
			configCapabilities: {},
			proc: fakeProc([JSON.stringify(RESULT_FRAME)]),
			metadata: meta(),
			reportProgress: async (u) => {
				progress.push(String(u.status));
			},
			callbacks: {
				reportState: async () => ({ session: {} as never, managedSession: {} as never }),
				reportEvents: async (batch) => {
					for (const e of batch) events.push(e.eventType);
					return "sent" as const;
				},
				reportUsage,
			},
			startEvent: {
				eventType: "HeadlessTaskStarted",
				category: "system_event",
				content: "s",
				rawPayload: {},
			},
			completionEvent: { success: "HeadlessTaskCompleted", failurePrefix: "HeadlessTaskFailed" },
		});
		await result.monitor;
		await Bun.sleep(20);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	return { events, progress, unhandled };
}

afterEach(async () => {
	await disposeAllHeadlessRuntimes?.();
});

describe("headless completion survives a failing usage report", () => {
	for (const kind of KINDS) {
		test(`headless x ${kind}`, async () => {
			cases.push(`headless:${kind}`);
			const calls: UsageRouteBody[] = [];
			const out = await runHeadless(failing(kind, calls));
			expect(calls.length).toBe(1);
			expect(calls[0]?.usage.models[0]?.runKey).toBe("act-contain");
			expect(out.events).toContain("HeadlessTaskCompleted");
			expect(out.progress.at(-1)).toBe("completed");
			expect(out.unhandled).toEqual([]);
		});
	}
	test("headless x a failed lane write (reportUsage resolves after the lane dropped the body)", async () => {
		cases.push("headless:lane-write");
		const calls: UsageRouteBody[] = [];
		const out = await runHeadless(async (b) => {
			calls.push(b);
			throw new Error("ENOSPC: the lane could not write");
		});
		expect(calls.length).toBe(1);
		expect(out.events).toContain("HeadlessTaskCompleted");
		expect(out.progress.at(-1)).toBe("completed");
		expect(out.unhandled).toEqual([]);
	});
});

describe("stream turn survives a failing usage report", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		await disposeAllClaudeStreamRuntimes({
			interruptMs: 0,
			stdinCloseMs: 300,
			termMs: 300,
			killMs: 300,
		});
		_resetClaudeStreamForTest();
		for (const h of harnesses.splice(0)) h.cleanup();
	});
	for (const kind of KINDS) {
		test(`stream x ${kind}`, async () => {
			cases.push(`stream:${kind}`);
			const h = createHarness({
				turns: [
					[
						INIT,
						{ say: { ...RESULT_FRAME, session_id: "$SESSION", user_message_uuids: ["$UUID"] } },
					],
				],
			});
			harnesses.push(h);
			const calls: UsageRouteBody[] = [];
			h.callbacks.reportUsage = failing(kind, calls);
			const unhandled: unknown[] = [];
			const onUnhandled = (r: unknown) => unhandled.push(r);
			process.on("unhandledRejection", onUnhandled);
			try {
				const rt = await h.start();
				rt.beginSettle();
				rt.settled();
				const sent = await rt.sendPrompt("go", "act-1");
				const outcome = await Promise.race([
					sent.done,
					new Promise<"hung">((r) => setTimeout(() => r("hung"), 3000)),
				]);
				await Bun.sleep(30);
				expect(outcome).not.toBe("hung");
				expect((outcome as { ok: boolean }).ok).toBe(true);
				expect(calls.length).toBe(1);
				expect(unhandled).toEqual([]);
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
		}, 15_000);
	}
});

describe("population", () => {
	test("the floor: 11 cases ran, with the named headless lane-write member", () => {
		expect(cases.length).toBeGreaterThanOrEqual(11);
		expect(cases).toContain("headless:lane-write");
	});
});
