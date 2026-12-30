import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { OWNER_ALL } from "../../../lib/owner-scope.js";
import { buildTreeLoaders } from "./useSessionTree.js";

const realFetch = globalThis.fetch;
let urls: string[] = [];
let respond: (url: string) => unknown = () => ({});

beforeEach(() => {
	urls = [];
	globalThis.fetch = (async (url: string) => {
		urls.push(String(url));
		return new Response(JSON.stringify(respond(String(url))), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as unknown as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const scope = { owner: OWNER_ALL, excludeScratch: true, host: "" };
const okEcho = { ownerScope: { kind: "all" }, hostFilter: { kind: "all" } };

describe("the tree's reads", () => {
	test("a node asks for 25 card rows of its project under the shared scope", async () => {
		respond = () => ({ ...okEcho, sessions: [], total: 0 });
		await buildTreeLoaders(scope, "u1").node("proj-1");
		const [url] = urls;
		expect(url).toContain("/sessions?");
		expect(url).toContain("view=card");
		expect(url).toContain("projectId=proj-1");
		expect(url).toContain("limit=25");
		expect(url).toContain("excludeScratch=true");
		expect(url).not.toContain("operational=");
	});

	test("it returns the rows and the project's total", async () => {
		respond = () => ({ ...okEcho, sessions: [{ sessionId: "s1" }], total: 31 });
		const read = await buildTreeLoaders(scope, "u1").node("p");
		expect(read.rows.length).toBe(1);
		expect(read.total).toBe(31);
	});

	test("an echo of another owner or machine is refused, and a missing echo when a scope was asked for", async () => {
		const mine = { owner: "me", excludeScratch: true, host: "" };
		respond = () => ({
			ownerScope: { kind: "all" },
			hostFilter: { kind: "all" },
			sessions: [],
			total: 0,
		});
		await expect(buildTreeLoaders(mine, "u1").node("p")).rejects.toThrow();
		respond = () => ({ hostFilter: { kind: "all" }, sessions: [], total: 0 });
		await expect(buildTreeLoaders(mine, "u1").node("p")).rejects.toThrow();
		const onHost = { owner: OWNER_ALL, excludeScratch: true, host: "mac-1" };
		respond = () => ({
			ownerScope: { kind: "all" },
			hostFilter: { kind: "all" },
			sessions: [],
			total: 0,
		});
		await expect(buildTreeLoaders(onHost, "u1").node("p")).rejects.toThrow();
		respond = () => ({ ownerScope: { kind: "all" }, sessions: [], total: 0 });
		await expect(buildTreeLoaders(onHost, "u1").node("p")).rejects.toThrow();
	});

	test("the project list is the observe-safe summary, reduced to id and name", async () => {
		respond = () => ({
			projects: [{ id: "a", name: "Alpha", githubRepoUrl: "https://x", defaultModel: "m" }],
		});
		const projects = await buildTreeLoaders(scope, "u1").projects();
		expect(urls[0]).toContain("/projects/summary");
		expect(projects).toEqual([{ id: "a", name: "Alpha" }]);
	});
});
