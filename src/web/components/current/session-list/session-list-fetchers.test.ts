import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { OWNER_ALL } from "../../../lib/owner-scope.js";
import { buildFetchers } from "./useSessionList.js";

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

describe("the list's four reads", () => {
	test("ask for card rows with the operational filter and limit, the scope and the search", async () => {
		respond = (url) =>
			url.includes("/stats")
				? { ...okEcho, truncated: true }
				: { ...okEcho, sessions: [], total: 0 };
		const f = buildFetchers(scope, "u1", "deploy");
		await f.waiting();
		await f.error();
		await f.recent();
		expect(await f.stats()).toEqual({ truncated: true });
		const [waiting, error, recent, stats] = urls;
		expect(waiting).toContain("view=card");
		expect(waiting).toContain("operational=waiting");
		expect(waiting).toContain("limit=25");
		expect(waiting).toContain("q=deploy");
		expect(waiting).toContain("excludeScratch=true");
		expect(error).toContain("operational=error");
		expect(error).toContain("limit=25");
		expect(recent).toContain("limit=50");
		expect(recent).not.toContain("operational=");
		expect(stats).toContain("/sessions/stats");
		expect(stats).toContain("excludeScratch=true");
	});

	test("an answer with no echo of the scope asked for is refused", async () => {
		respond = () => ({ sessions: [], total: 0 });
		const f = buildFetchers({ ...scope, owner: "me" }, "u1", "");
		await expect(f.waiting()).rejects.toBeDefined();
		await expect(f.recent()).rejects.toBeDefined();
	});

	test("an answer with no machine echo is refused when a machine was asked for", async () => {
		respond = () => ({ ownerScope: { kind: "all" }, sessions: [], total: 0 });
		const f = buildFetchers({ ...scope, host: "box-1" }, "u1", "");
		await expect(f.recent()).rejects.toBeDefined();
	});

	test("stats are refused without the echo too", async () => {
		respond = () => ({ truncated: false });
		const f = buildFetchers({ ...scope, host: "box-1" }, "u1", "");
		await expect(f.stats()).rejects.toBeDefined();
	});
});
