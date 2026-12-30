import { describe, expect, test } from "bun:test";
import { INTERRUPTED_STATUS } from "../../shared/stop-turn.js";
import { EVENTS_PAGE_LIMIT, hasFailureSignal } from "./failure-signal.js";
import {
	EARLIER_FAILURES_NOT_LOADED,
	MAX_FAILURES_SHOWN,
	SESSION_FAILED_TEXT,
	TOOL_FAILURE_TEXT_MAX,
	failureHeadline,
	summarizeFailures,
	toolFailureText,
} from "./failure-summary.js";

const ev = (id: number, eventType: string, content: string, rawPayload?: unknown) =>
	({ id, eventType, content, rawPayload }) as never;
const base = { controlActions: [], sessionStatus: "active" as const, loadedEventCount: 10 };

describe("summarizeFailures (M7)", () => {
	test("nothing failed: nothing to say", () => {
		const m = summarizeFailures({ ...base, events: [ev(1, "Stop", "done")] });
		expect(m.total).toBe(0);
		expect(m.items).toEqual([]);
	});

	test("failed turns and tool calls, newest first, each with its event id to jump to", () => {
		const m = summarizeFailures({
			...base,
			events: [
				ev(3, "HeadlessPromptFailed", "The turn didn't finish."),
				ev(9, "PostToolUseFailure", "Exit code 1"),
			],
		});
		expect(m.items.map((i) => i.eventId)).toEqual([9, 3]);
		expect(m.items[0]?.kind).toBe("tool");
		expect(m.items[1]?.kind).toBe("turn");
	});

	test("a turn a person stopped is not a failure", () => {
		const m = summarizeFailures({
			...base,
			events: [ev(4, "HeadlessPromptFailed", "x", { status: INTERRUPTED_STATUS })],
		});
		expect(m.total).toBe(0);
	});

	test("a failed control action is named, with its host text, and has no jump", () => {
		const m = summarizeFailures({
			...base,
			controlActions: [
				{
					id: "a1",
					actionType: "resume",
					status: "failed",
					error: "Host went away",
					metadata: null,
				},
				{ id: "a2", actionType: "stop", status: "succeeded", error: null, metadata: null },
			] as never,
			events: [],
		});
		expect(m.total).toBe(1);
		expect(m.items[0]?.kind).toBe("action");
		expect(m.items[0]?.eventId).toBeNull();
		expect(m.items[0]?.text).toContain("Host went away");
	});

	test("a failed session with no failure row loaded still says so", () => {
		const m = summarizeFailures({ ...base, sessionStatus: "failed", events: [] });
		expect(m.items.map((i) => i.text)).toEqual([SESSION_FAILED_TEXT]);
	});

	test("shows at most the cap; the total counts all", () => {
		const events = Array.from({ length: MAX_FAILURES_SHOWN + 2 }, (_, i) =>
			ev(i + 1, "PostToolUseFailure", `f${i}`),
		);
		const m = summarizeFailures({ ...base, events });
		expect(m.items).toHaveLength(MAX_FAILURES_SHOWN);
		expect(m.total).toBe(MAX_FAILURES_SHOWN + 2);
		expect(failureHeadline(m)).toBe(`${m.total} failures in this session`);
		expect(failureHeadline({ total: 1 })).toBe("1 failure in this session");
	});

	test("a full page of events means earlier failures may not be loaded; a short page doesn't", () => {
		const events = [ev(1, "PostToolUseFailure", "x")];
		expect(
			summarizeFailures({ ...base, events, loadedEventCount: EVENTS_PAGE_LIMIT }).earlierNotLoaded,
		).toBe(true);
		expect(summarizeFailures({ ...base, events, loadedEventCount: 20 }).earlierNotLoaded).toBe(
			false,
		);
		expect(EARLIER_FAILURES_NOT_LOADED).toBe("Earlier failures not loaded");
	});
});

describe("hasFailureSignal", () => {
	test("is true for any failure source and false otherwise", () => {
		expect(hasFailureSignal([], [], "active")).toBe(false);
		expect(hasFailureSignal([], [], "failed")).toBe(true);
		expect(hasFailureSignal([], [{ status: "failed" }], "active")).toBe(true);
		expect(hasFailureSignal([{ eventType: "PostToolUseFailure" }], [], "active")).toBe(true);
		expect(hasFailureSignal([{ eventType: "Stop" }], [{ status: "queued" }], "active")).toBe(false);
	});
});

describe("failed tool calls name what ran and why (review finding 4)", () => {
	const fail = (over: Record<string, unknown>) =>
		({ id: 9, eventType: "PostToolUseFailure", content: "Failed: Bash", ...over }) as never;

	test("command from the raw payload and the error's first line", () => {
		const text = toolFailureText(
			fail({
				toolName: "Bash",
				rawPayload: {
					tool_input: { command: "bun test parser" },
					error: "Exit code 1\n3 tests failed",
				},
			}),
		);
		expect(text).toBe("Bash `bun test parser` failed: Exit code 1");
	});

	test("the input column stands in when the raw payload has none", () => {
		const text = toolFailureText(
			fail({
				toolName: "Read",
				toolInput: { file_path: "/a/b.ts" },
				rawPayload: { error: "ENOENT" },
			}),
		);
		expect(text).toBe("Read `/a/b.ts` failed: ENOENT");
	});

	test("controls are stripped, long parts are cut, and the whole line stays near 120 characters", () => {
		const text = toolFailureText(
			fail({
				toolName: "Bash",
				rawPayload: {
					tool_input: { command: `echo \u202e${"x".repeat(300)}` },
					error: `\u0007${"e".repeat(400)}`,
				},
			}),
		) as string;
		expect(text.includes("\u0007") || text.includes("\u202e")).toBe(false);
		expect(text.length).toBeLessThanOrEqual(TOOL_FAILURE_TEXT_MAX + 12);
		expect(text.startsWith("Bash `echo ")).toBe(true);
		expect(text).toContain("failed: ");
	});

	test("no error text: the sentence still ends cleanly; no tool name: the row's content is used", () => {
		expect(toolFailureText(fail({ toolName: "Bash", rawPayload: {} }))).toBe("Bash failed.");
		expect(toolFailureText(fail({ toolName: null, rawPayload: {} }))).toBeNull();
		const m = summarizeFailures({
			...base,
			events: [fail({ toolName: null, content: "Exit code 2" })],
		});
		expect(m.items[0]?.text).toBe("Exit code 2");
	});

	test("the summary uses it, with the same jump target", () => {
		const m = summarizeFailures({
			...base,
			events: [
				fail({ toolName: "Bash", rawPayload: { tool_input: { command: "ls" }, error: "boom" } }),
			],
		});
		expect(m.items[0]).toMatchObject({ kind: "tool", eventId: 9, text: "Bash `ls` failed: boom" });
	});
});
