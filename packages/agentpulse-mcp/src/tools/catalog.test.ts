/**
 * Tests for catalog.ts (AGEN-12 Phase 3): search, list_projects,
 * list_templates/get_template, list_launches/get_launch. get_stats already
 * covered by server.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../server.js";
import { FAKE_STATS, fakeClient } from "../test-support.js";
import type { HostFilterEcho, LaunchRequest, OwnerScopeEcho, SessionTemplate } from "../types.js";
import { registerCatalogTools } from "./catalog.js";

/** Minimal fixtures — LaunchRequest/SessionTemplate carry ~15-30 fields irrelevant to these pass-through happy-path tests; cast rather than enumerate every one. */
const fakeLaunchRequest = (overrides: Partial<LaunchRequest>): LaunchRequest =>
	overrides as LaunchRequest;
const fakeTemplate = (overrides: Partial<SessionTemplate>): SessionTemplate =>
	overrides as SessionTemplate;

function newContext(client: ReturnType<typeof fakeClient>): ToolContext {
	const server = new McpServer({ name: "agentpulse-test", version: "0.0.0-test" });
	return { server, client, registry: [] };
}

async function connect(ctx: ToolContext) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const mcpClient = new Client({ name: "test-client", version: "0.0.0" });
	await Promise.all([mcpClient.connect(clientTransport), ctx.server.connect(serverTransport)]);
	return mcpClient;
}

function textOf(result: unknown): string {
	const content = (result as { content?: unknown }).content;
	return (content as Array<{ type: string; text: string }>)[0]?.text ?? "";
}

describe("get_stats — owner scope", () => {
	const USER_ID = "3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b";
	const ECHOES: Array<[string, OwnerScopeEcho]> = [
		["me", { kind: "me", userId: USER_ID }],
		["unassigned", { kind: "unassigned" }],
		["service", { kind: "service" }],
		[USER_ID, { kind: "user", userId: USER_ID }],
	];

	async function callStats(args: Record<string, unknown>, echo: OwnerScopeEcho | undefined) {
		const asked: Array<string | undefined> = [];
		let authMeCalls = 0;
		const ctx = newContext(
			fakeClient({
				getAuthMe: async () => {
					authMeCalls += 1;
					throw new Error("identity is not the capability test any more");
				},
				getStats: async (params) => {
					asked.push(params?.owner);
					const response = { ...FAKE_STATS, ...(echo ? { ownerScope: echo } : {}) };
					return response;
				},
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "get_stats", arguments: args });
		return { result, asked, authMeCalls: () => authMeCalls };
	}

	test("owner is forwarded, and counts echoing that scope are accepted", async () => {
		for (const [owner, echo] of ECHOES) {
			const { result, asked } = await callStats({ owner }, echo);
			expect({ owner, isError: result.isError }).toEqual({ owner, isError: undefined });
			expect(asked).toEqual([owner]);
		}
	});

	test("counts without the echo are refused, never shown as the caller's", async () => {
		for (const [owner] of ECHOES) {
			const { result } = await callStats({ owner }, undefined);
			expect({ owner, isError: result.isError }).toEqual({ owner, isError: true });
			expect(textOf(result)).toContain("owner");
			expect(textOf(result)).not.toContain("activeSessions");
		}
	});

	test("counts echoing a different scope than the one asked for are refused", async () => {
		const { result } = await callStats({ owner: "me" }, { kind: "all" });
		expect(result.isError).toBe(true);
		const other = await callStats({ owner: "service" }, { kind: "unassigned" });
		expect(other.result.isError).toBe(true);
	});

	test("without owner, or with all, nothing is required of the server", async () => {
		const bare = await callStats({}, undefined);
		expect(bare.result.isError).toBeFalsy();
		expect(bare.asked).toEqual([undefined]);
		const all = await callStats({ owner: "all" }, undefined);
		expect(all.result.isError).toBeFalsy();
		expect(all.asked).toEqual(["all"]);
	});

	test("no request for the caller's identity is made", async () => {
		const { authMeCalls } = await callStats({ owner: "me" }, { kind: "me", userId: USER_ID });
		expect(authMeCalls()).toBe(0);
	});
});

describe("get_stats — machine filter", () => {
	async function callStats(args: Record<string, unknown>, echo: HostFilterEcho | undefined) {
		const asked: Array<string | undefined> = [];
		const ctx = newContext(
			fakeClient({
				getStats: async (params) => {
					asked.push(params?.host);
					return { ...FAKE_STATS, ...(echo ? { hostFilter: echo } : {}) };
				},
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "get_stats", arguments: args });
		return { result, asked };
	}

	test("a machine is forwarded and counts that say they cover it are accepted", async () => {
		const { result, asked } = await callStats(
			{ host: "build-01" },
			{ kind: "host", host: "build-01" },
		);
		expect(result.isError).toBeFalsy();
		expect(asked).toEqual(["build-01"]);
		const unknown = await callStats({ no_host: true }, { kind: "unknown" });
		expect(unknown.result.isError).toBeFalsy();
		expect(unknown.asked).toEqual(["\u001funknown"]);
	});

	test("counts without the echo, or for another machine, are refused", async () => {
		for (const echo of [undefined, { kind: "all" }, { kind: "host", host: "edge-02" }] as Array<
			HostFilterEcho | undefined
		>) {
			const { result } = await callStats({ host: "build-01" }, echo);
			expect({ echo, isError: result.isError }).toEqual({ echo, isError: true });
		}
	});

	test("it composes with owner: both must be confirmed", async () => {
		const ctx = newContext(
			fakeClient({
				getStats: async (params) => {
					expect(params).toEqual({ owner: "service", host: "build-01" });
					return { ...FAKE_STATS, ownerScope: { kind: "service" }, hostFilter: { kind: "all" } };
				},
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({
			name: "get_stats",
			arguments: { owner: "service", host: "build-01" },
		});
		expect(result.isError).toBe(true);
	});

	test("both flags together, or a bad name, are rejected before any request; no filter needs nothing", async () => {
		const both = await callStats({ host: "x", no_host: true }, { kind: "all" });
		expect(both.result.isError).toBe(true);
		expect(both.asked).toEqual([]);
		const bad = await callStats({ host: "a\nb" }, { kind: "all" });
		expect(bad.result.isError).toBe(true);
		const bare = await callStats({}, undefined);
		expect(bare.result.isError).toBeFalsy();
		expect(bare.asked).toEqual([undefined]);
	});
});

describe("search — cap behavior (test-contract 13)", () => {
	test("an oversized aggregate of hit snippets is capped via output.ts, not passed through raw", async () => {
		const hits = Array.from({ length: 500 }, (_, i) => ({
			kind: "event" as const,
			sessionId: `s${i}`,
			eventId: i,
			eventType: "PostToolUse",
			snippet: "x".repeat(200),
			score: 1,
			timestamp: "2026-01-01 00:00:00",
			sessionDisplayName: null,
			sessionCwd: null,
		}));
		const ctx = newContext(
			fakeClient({
				search: async () => ({ hits, total: hits.length, backend: "sqlite-fts5" }),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "search", arguments: { q: "test" } });
		expect(result.isError).toBeFalsy();
		const text = textOf(result);
		expect(text.length).toBeLessThan(JSON.stringify({ hits, total: hits.length }).length);
		const parsed = JSON.parse(text);
		expect(parsed.truncated).toBeDefined();
	});

	test("a single oversized snippet is capped, not truncated to an empty preview", async () => {
		const hits = [
			{
				kind: "event" as const,
				sessionId: "s1",
				eventId: 1,
				eventType: "PostToolUse",
				snippet: "y".repeat(5000),
				score: 1,
				timestamp: "2026-01-01 00:00:00",
				sessionDisplayName: null,
				sessionCwd: null,
			},
		];
		const ctx = newContext(
			fakeClient({ search: async () => ({ hits, total: 1, backend: "sqlite-fts5" }) }),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "search", arguments: { q: "test" } });
		const parsed = JSON.parse(textOf(result));
		expect(parsed.hits[0].snippet.length).toBeLessThan(600);
	});
});

describe("list_projects (F23: manage-scoped — mapProject() carries arbitrary notes/metadata + githubRepoUrl userinfo)", () => {
	test("returns projects + total from the client", async () => {
		const ctx = newContext(
			fakeClient({
				listProjects: async () => ({
					projects: [
						{
							id: "p1",
							name: "proj",
							cwd: "/repo",
							githubRepoUrl: null,
							defaultAgentType: null,
							defaultModel: null,
							defaultLaunchMode: null,
							notes: null,
							tags: [],
							isFavorite: false,
							metadata: {},
							createdAt: "2026-01-01 00:00:00",
							updatedAt: "2026-01-01 00:00:00",
						},
					],
					total: 1,
				}),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "list_projects", arguments: {} });
		const parsed = JSON.parse(textOf(result));
		expect(parsed.total).toBe(1);
		expect(parsed.projects[0].id).toBe("p1");
	});

	test("is NOT registered under observe-only (F23)", () => {
		const ctx = newContext(fakeClient());
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		expect(ctx.registry.map((r) => r.name)).not.toContain("list_projects");
	});
});

describe("list_projects_summary (AIMR-214 Phase A: observe-scoped, redacted DTO)", () => {
	test("returns the reduced projects list from the client", async () => {
		const ctx = newContext(
			fakeClient({
				listProjectsSummary: async () => ({
					projects: [
						{
							id: "p1",
							name: "proj",
							defaultAgentType: "claude_code",
							defaultModel: null,
							defaultLaunchMode: null,
							githubRepoUrl: "https://github.com/acme/repo",
						},
					],
				}),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "list_projects_summary", arguments: {} });
		expect(result.isError).toBeFalsy();
		const parsed = JSON.parse(textOf(result));
		expect(parsed.total).toBe(1);
		expect(parsed.projects[0]).toEqual({
			id: "p1",
			name: "proj",
			defaultAgentType: "claude_code",
			defaultModel: null,
			defaultLaunchMode: null,
			githubRepoUrl: "https://github.com/acme/repo",
		});
	});

	test("IS registered under observe-only (unlike list_projects, F23)", () => {
		const ctx = newContext(fakeClient());
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		expect(ctx.registry.map((r) => r.name)).toContain("list_projects_summary");
	});

	test("is also registered when hasManage is true (observe tools stay visible under manage)", () => {
		const ctx = newContext(fakeClient());
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		expect(ctx.registry.map((r) => r.name)).toContain("list_projects_summary");
	});
});

describe("manage-only tools require manage scope to register", () => {
	test("list_projects/list_templates/get_template/list_launches/get_launch are not registered under observe-only", () => {
		const ctx = newContext(fakeClient());
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const names = ctx.registry.map((r) => r.name);
		expect(names).not.toContain("list_projects");
		expect(names).not.toContain("list_templates");
		expect(names).not.toContain("get_template");
		expect(names).not.toContain("list_launches");
		expect(names).not.toContain("get_launch");
	});

	test("they ARE registered when hasManage is true", () => {
		const ctx = newContext(fakeClient());
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const names = ctx.registry.map((r) => r.name);
		expect(names).toContain("list_projects");
		expect(names).toContain("list_templates");
		expect(names).toContain("get_template");
		expect(names).toContain("list_launches");
		expect(names).toContain("get_launch");
	});
});

describe("list_templates / list_launches / get_launch — happy path (tessa H-3)", () => {
	test("list_templates returns real template rows", async () => {
		const ctx = newContext(
			fakeClient({
				listTemplates: async () => ({
					templates: [
						fakeTemplate({
							id: "t1",
							name: "default",
							agentType: "claude_code",
							cwd: "/repo",
							env: { SOME_KEY: "value" },
						}),
					],
					total: 1,
				}),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "list_templates", arguments: {} });
		expect(result.isError).toBeFalsy();
		const parsed = JSON.parse(textOf(result));
		expect(parsed.total).toBe(1);
		expect(parsed.templates[0].id).toBe("t1");
		expect(parsed.templates[0].env).toEqual({ SOME_KEY: "value" });
	});

	test("list_launches returns real launch rows", async () => {
		const ctx = newContext(
			fakeClient({
				listLaunches: async () => ({
					launches: [fakeLaunchRequest({ id: "l1", status: "queued" })],
					total: 1,
				}),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "list_launches", arguments: {} });
		expect(result.isError).toBeFalsy();
		const parsed = JSON.parse(textOf(result));
		expect(parsed.total).toBe(1);
		expect(parsed.launches[0].id).toBe("l1");
	});

	test("get_launch returns launchRequest + session from the client", async () => {
		const ctx = newContext(
			fakeClient({
				getLaunch: async () => ({
					launchRequest: fakeLaunchRequest({ id: "l1", status: "running" }),
					session: null,
				}),
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({ name: "get_launch", arguments: { launch_id: "l1" } });
		expect(result.isError).toBeFalsy();
		const parsed = JSON.parse(textOf(result));
		expect(parsed.launchRequest.id).toBe("l1");
		expect(parsed.session).toBeNull();
	});
});

describe("get_template / get_launch — pass-through with nonexistent id → isError", () => {
	test("get_template with an id the fake client 404s on", async () => {
		const { ApiError } = await import("../client.js");
		const ctx = newContext(
			fakeClient({
				getTemplate: async () => {
					throw new ApiError(404, { error: "Template not found" });
				},
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: true });
		const mcpClient = await connect(ctx);
		const result = await mcpClient.callTool({
			name: "get_template",
			arguments: { template_id: "nope" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Template not found");
	});
});

describe("get_usage_summary (AGEN-164)", () => {
	const answer = {
		ownerScope: { kind: "all" } as OwnerScopeEcho,
		hostFilter: { kind: "all" } as HostFilterEcho,
		since: "2026-12-01 00:00:00",
		totals: {
			sessions: 1,
			totalTokens: 10,
			estCostUsd: null,
			costLowerBound: false,
			unpricedTokens: 10,
		},
		byModel: [],
		topSessions: [],
	};
	async function call(args: Record<string, unknown>, reply: Record<string, unknown>) {
		const asked: unknown[] = [];
		const ctx = newContext(
			fakeClient({
				getUsageAggregate: async (params) => {
					asked.push(params);
					return { ...answer, ...reply } as never;
				},
			}),
		);
		registerCatalogTools(ctx, { hasObserve: true, hasManage: false });
		const mcpClient = await connect(ctx);
		return {
			result: await mcpClient.callTool({ name: "get_usage_summary", arguments: args }),
			asked,
		};
	}
	test("forwards owner, machine and days; accepts a confirming answer", async () => {
		const { result, asked } = await call(
			{ owner: "all", host: "m1", days: 7 },
			{ hostFilter: { kind: "host", host: "m1" } },
		);
		expect(result.isError).toBeFalsy();
		expect(asked).toEqual([{ owner: "all", host: "m1", days: 7 }]);
	});
	test("refuses an answer for another machine or no machine echo", async () => {
		const wrong = await call({ host: "m1" }, { hostFilter: { kind: "all" } });
		expect(wrong.result.isError).toBe(true);
		const none = await call({ owner: "me" }, { ownerScope: undefined });
		expect(none.result.isError).toBe(true);
	});
	test("passes degraded through with a plain note", async () => {
		const { result } = await call({}, { degraded: true });
		expect(textOf(result)).toContain("unavailable");
	});
});
