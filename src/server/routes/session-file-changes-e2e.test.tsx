/**
 * AGEN-183: hook posts as each agent sends them, through ingest, redaction and storage, and back out of
 * both file-change reads. Real database, either dialect.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { renderToStaticMarkup } from "react-dom/server";
import "../db/__test_db.js";
import type { FileChangeDetail, FileChangeIndex } from "../../shared/file-changes.js";

const { ChangesView, OpenFile } = await import(
	"../../web/components/session-detail/SessionChangesTab.js"
);
const { buildSections, fromPage } = await import(
	"../../web/components/session-detail/file-changes-view.js"
);
const { INITIAL_STATE } = await import("../../web/components/session-detail/useFileChanges.js");
const { config } = await import("../config.js");
const { initializeDatabase } = await import("../db/client.js");
const { ingest, getInFlightCount } = await import("./ingest.js");
const { sessionsRouter } = await import("./sessions.js");
const { supervisorsAgentRouter } = await import("./supervisors.js");
const { createSupervisorEnrollmentToken } = await import("../auth/supervisor-auth.js");
const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
const { deleteAllSupervisors } = await import("../services/__test_supervisors.js");
const { REPLAY_HEADER } = await import("../../shared/hook-headers.js");
const { _resetBucketsForTest } = await import("../middleware/hook-rate-limit.js");
const { _resetEventDedupForTest } = await import("../services/event-dedup.js");

const app = new Hono()
	.route("/api/v1", supervisorsAgentRouter)
	.route("/api/v1", ingest)
	.route("/api/v1", sessionsRouter);
const originalDisableAuth = config.disableAuth;

beforeAll(async () => {
	await initializeDatabase();
	(config as Record<string, unknown>).disableAuth = true;
	_resetBucketsForTest();
	_resetEventDedupForTest();
});
afterAll(async () => {
	await deleteAllSupervisors();
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
});

async function post(agent: string, body: unknown, query = "") {
	const res = await app.request(`/api/v1/hooks${query}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Agent-Type": agent,
			"X-AgentPulse-Delivery-Id": crypto.randomUUID(),
		},
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(200);
	for (let i = 0; getInFlightCount() > 0; i++) {
		expect(i).toBeLessThan(500);
		await Bun.sleep(5);
	}
}

async function get<T>(path: string): Promise<T> {
	const res = await app.request(`/api/v1${path}`);
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

const SECRET = `sk-ant-${"api03-"}${"A".repeat(40)}`;
const BEFORE = "const key = '';\n";
const AFTER = `const key = '${SECRET}';\n`;
const PATCH = `*** Begin Patch\n*** Update File: src/a.ts\n@@\n-${BEFORE}+${AFTER}*** End Patch`;

const nativeHooks = (agent: string, tool: string, input: unknown, response: unknown) => {
	return async (sessionId: string) => {
		const base = { session_id: sessionId, cwd: "/repo" };
		await post(agent, { ...base, hook_event_name: "UserPromptSubmit", prompt: "add the key" });
		for (const hook_event_name of ["PreToolUse", "PostToolUse"]) {
			await post(agent, {
				...base,
				hook_event_name,
				tool_name: tool,
				tool_input: input,
				tool_use_id: "call-1",
				...(hook_event_name === "PostToolUse" ? { tool_response: response } : {}),
			});
		}
	};
};

const openCode = (line: 1 | 2, promptEvent: string, afterEvent: string) => {
	return async (sessionId: string) => {
		const envelope = (hook_event_name: string, data: unknown) => ({
			session_id: sessionId,
			hook_event_name,
			opencode: { line, protocol: 1, version: line === 1 ? "1.19.5" : "2.2.6" },
			cwd: "/repo",
			data,
		});
		await post("opencode", envelope(promptEvent, { text: "add the key" }));
		await post(
			"opencode",
			envelope(afterEvent, {
				tool: "edit",
				tool_use_id: "call-1",
				input: { filePath: "src/a.ts", oldString: BEFORE, newString: AFTER },
				status: "completed",
				output: "Edit applied successfully.",
			}),
		);
	};
};

const AGENTS: [string, (sessionId: string) => Promise<void>][] = [
	[
		"Claude Code",
		nativeHooks(
			"claude_code",
			"Edit",
			{ file_path: "src/a.ts", old_string: BEFORE, new_string: AFTER },
			{ success: true },
		),
	],
	[
		"Codex",
		nativeHooks(
			"codex_cli",
			"apply_patch",
			{ command: PATCH },
			"Success. Updated the following files:\nM src/a.ts",
		),
	],
	[
		"Copilot",
		async (sessionId) => {
			const base = { sessionId, cwd: "/repo" };
			await post("copilot_cli", { ...base, prompt: "add the key" }, "?event=userPromptSubmitted");
			await post(
				"copilot_cli",
				{
					...base,
					toolName: "edit",
					toolArgs: { path: "src/a.ts", old_str: BEFORE, new_str: AFTER },
					toolResponse: "ok",
				},
				"?event=postToolUse",
			);
		},
	],
	["OpenCode 1", openCode(1, "chat.message", "tool.execute.after")],
	["OpenCode 2", openCode(2, "session.inbox.enqueued", "tool.after")],
];

describe("hook posts come back from both file-change reads", () => {
	for (const [name, send] of AGENTS) {
		test(name, async () => {
			const sessionId = `fc-e2e-${crypto.randomUUID()}`;
			await send(sessionId);

			const index = await get<FileChangeIndex>(`/sessions/${sessionId}/file-changes`);
			expect(index.nextBeforeId).toBeNull();
			expect(index.prompts.map((p) => p.excerpt)).toEqual(["add the key"]);
			expect(index.edits).toHaveLength(1);
			const [edit] = index.edits;
			expect(edit).toMatchObject({ result: "applied", content: "recorded", masked: true });
			expect(edit?.eventId).toBeGreaterThan(index.prompts[0]?.eventId as number);
			expect(edit?.files.map((f) => [f.path, f.added, f.removed, f.exact])).toEqual([
				["src/a.ts", 1, 1, true],
			]);

			const detail = await get<FileChangeDetail>(
				`/sessions/${sessionId}/file-changes/detail?ids=${edit?.eventId}`,
			);
			expect(detail.notFound).toEqual([]);
			expect(detail.edits.map((e) => e.eventId)).toEqual([edit?.eventId as number]);
			const text = JSON.stringify(detail);
			expect(text).toContain("[REDACTED");
			expect(text).toContain("src/a.ts");
			expect(text + JSON.stringify(index)).not.toContain(SECRET);

			const tab = renderToStaticMarkup(
				<ChangesView
					state={{ ...INITIAL_STATE, phase: "ready", list: fromPage(index) }}
					actions={{} as never}
					subject={{ agentType: "claude_code", managed: false, fork: false }}
					cwd="/repo"
					announce={() => {}}
				/>,
			);
			expect(tab).toMatch(/<h2[^>]*>.*add the key<\/h2>/);
			expect(tab).toContain("1 file · +1 \u22121");
			expect(tab).toContain('aria-label="src/a.ts, 1 edit, 1 line added, 1 removed"');

			const row = buildSections(fromPage(index))[0]?.files[0];
			const open = renderToStaticMarkup(
				<OpenFile
					row={row as never}
					details={new Map(detail.edits.map((e) => [e.eventId, e]))}
					status={{ loading: false, failed: false, more: 0 }}
					onMore={() => {}}
					onRetry={() => {}}
				/>,
			);
			expect(open).toContain("const key = &#x27;&#x27;;");
			expect(open).toContain("const key = &#x27;[REDACTED");
			expect(open).toContain("Added ");
			expect(open).toContain("Removed ");
			expect(tab + open).not.toContain(SECRET);
		});
	}

	test("a deleted notebook cell is said to be deleted", async () => {
		const sessionId = `fc-e2e-${crypto.randomUUID()}`;
		await nativeHooks(
			"claude_code",
			"NotebookEdit",
			{ notebook_path: "n.ipynb", new_source: "", edit_mode: "delete" },
			{ success: true },
		)(sessionId);
		const index = await get<FileChangeIndex>(`/sessions/${sessionId}/file-changes`);
		expect(index.v).toBe(1);
		expect(index.edits[0]?.files[0]?.cell).toBe("deleted");
		const id = index.edits[0]?.eventId as number;
		const detail = await get<FileChangeDetail>(
			`/sessions/${sessionId}/file-changes/detail?ids=${id}`,
		);
		expect(detail.edits[0]?.files[0]).toMatchObject({ cell: "deleted", blocks: [] });
		expect(buildSections(fromPage(index))[0]?.files[0]?.counts).toBe(
			"1 edit · Notebook cell deleted",
		);
	});
});

/** Registers a host that owns `sessionId` and posts one event to it as a late replay. */
async function postLateEvent(sessionId: string, event: Record<string, unknown>) {
	const { token } = await createSupervisorEnrollmentToken(`fc-${crypto.randomUUID()}`, null, null);
	const id = crypto.randomUUID();
	const json = { "Content-Type": "application/json" };
	const registered = await app.request("/api/v1/supervisors/register", {
		method: "POST",
		headers: json,
		body: JSON.stringify({
			hostName: "fc-host",
			platform: "linux",
			arch: "x64",
			version: "1.0.0",
			enrollmentToken: token,
			id,
		}),
	});
	const { supervisorCredential } = (await registered.json()) as { supervisorCredential: string };
	await seedOwnedLaunch(sessionId, id);
	const res = await app.request(`/api/v1/supervisors/${id}/managed-sessions/${sessionId}/events`, {
		method: "POST",
		headers: { ...json, Authorization: `Bearer ${supervisorCredential}`, [REPLAY_HEADER]: "1" },
		body: JSON.stringify({ events: [event] }),
	});
	expect(res.status).toBe(200);
}

describe("which rows start a group", () => {
	const hooks = (sessionId: string) => {
		const base = { session_id: sessionId, cwd: "/repo" };
		return {
			prompt: (prompt?: string) =>
				post("claude_code", { ...base, hook_event_name: "UserPromptSubmit", prompt }),
			edit: (path: string) =>
				post("claude_code", {
					...base,
					hook_event_name: "PostToolUse",
					tool_name: "Edit",
					tool_input: { file_path: path, old_string: "a", new_string: "b" },
					tool_use_id: `call-${path}`,
					tool_response: { success: true },
				}),
		};
	};
	const groups = async (sessionId: string) => {
		const index = await get<FileChangeIndex>(`/sessions/${sessionId}/file-changes`);
		return buildSections(fromPage(index))
			.map((s) => ({
				excerpt: index.prompts.find((p) => s.key === String(p.eventId))?.excerpt ?? null,
				files: s.files.map((f) => f.path).sort(),
			}))
			.reverse();
	};

	test("a prompt with no text does; one that was never sent can't", async () => {
		const sessionId = `fc-e2e-${crypto.randomUUID()}`;
		const agent = hooks(sessionId);
		await agent.prompt("first");
		await agent.edit("a.ts");
		// An image-only prompt that no hook reports leaves no row, so this edit stays under "first".
		await agent.edit("b.ts");
		await agent.prompt();
		await agent.edit("c.ts");
		expect(await groups(sessionId)).toEqual([
			{ excerpt: "first", files: ["a.ts", "b.ts"] },
			{ excerpt: null, files: ["c.ts"] },
		]);
	});

	test("a late InteractivePromptObserved row never does", async () => {
		const sessionId = `fc-e2e-${crypto.randomUUID()}`;
		const agent = hooks(sessionId);
		await agent.prompt("first");
		await agent.edit("a.ts");
		await postLateEvent(sessionId, {
			eventType: "InteractivePromptObserved",
			category: "prompt",
			content: "typed earlier",
			rawPayload: { source: "host_terminal" },
		});
		await agent.edit("b.ts");
		const timeline = await get<{ events: { eventType: string; category: string }[] }>(
			`/sessions/${sessionId}`,
		);
		expect(timeline.events).toContainEqual(
			expect.objectContaining({ eventType: "InteractivePromptObserved", category: "prompt" }),
		);
		expect(await groups(sessionId)).toEqual([{ excerpt: "first", files: ["a.ts", "b.ts"] }]);
	});
});
