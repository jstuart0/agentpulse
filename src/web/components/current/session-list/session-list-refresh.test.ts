/**
 * AGEN-188 Phase 4: nothing broadcasts a deletion, so a list and a tree are made true again by reading, with the
 * socket up or not. These drive the real hooks (timers held by hand, reads answered by a stubbed fetch):
 *  - a session deleted elsewhere is gone by the next 60 s reconcile while the socket is connected;
 *  - a reconnect, which may have missed events, reads again at once.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { useConnectionStore } from "../../../stores/connection-store.js";
import { useDashboardScopeStore } from "../../../stores/dashboard-scope-store.js";
import { useUserStore } from "../../../stores/user-store.js";
import {
	flush,
	installDomStubs,
	removeDomStubs,
	renderHook,
} from "../../../test-utils/render-hook.js";
import { useSessionTree } from "../session-tree/useSessionTree.js";
import { row } from "./session-list-test-utils.js";
import { RECONCILE_MS, useSessionList } from "./useSessionList.js";

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const echo = { ownerScope: { kind: "all" }, hostFilter: { kind: "all" } };

let held: Array<{ id: number; fn: () => void; ms: number }> = [];
let urls: string[] = [];
/** The ids the server currently has, newest first. */
let server: string[] = [];

function answer(url: string): unknown {
	if (url.includes("/projects/summary")) return { projects: [{ id: "p1", name: "App" }] };
	if (url.includes("/sessions/stats")) return { ...echo, truncated: false };
	if (url.includes("operational=")) return { ...echo, sessions: [], total: 0 };
	return { ...echo, sessions: server.map((id) => row(id)), total: server.length };
}

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());
beforeEach(() => {
	held = [];
	urls = [];
	server = ["s1", "s2", "s3"];
	let n = 0;
	globalThis.setInterval = ((fn: () => void, ms: number) => {
		held.push({ id: ++n, fn, ms });
		return n;
	}) as unknown as typeof setInterval;
	globalThis.clearInterval = ((id: number) => {
		held = held.filter((h) => h.id !== id);
	}) as unknown as typeof clearInterval;
	globalThis.fetch = (async (url: string) => {
		urls.push(String(url));
		return new Response(JSON.stringify(answer(String(url))), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as unknown as typeof fetch;
	useUserStore.setState({ userId: "u1", mode: "solo" } as never);
	useDashboardScopeStore.setState({
		owner: "all",
		resolved: true,
		host: "",
		hostResolved: true,
		search: "",
	} as never);
	useConnectionStore.setState({ wsState: "connected", lastConnectedAt: 1 });
});
afterEach(() => {
	globalThis.fetch = realFetch;
	globalThis.setInterval = realSetInterval;
	globalThis.clearInterval = realClearInterval;
});

async function fireIntervals(ms: number): Promise<void> {
	await act(async () => {
		for (const h of [...held]) if (h.ms === ms) h.fn();
	});
	await flush();
}

async function reconnect(): Promise<void> {
	await act(async () => {
		useConnectionStore.setState({ wsState: "connected", lastConnectedAt: 2 });
	});
	await flush();
}

const ids = (rows: readonly { sessionId: string }[] | null | undefined) =>
	rows?.map((r) => r.sessionId);

describe("the session list", () => {
	async function mount() {
		const h = renderHook((active: boolean) => useSessionList(active), true);
		await h.render(true);
		await flush();
		return h;
	}

	test("a session deleted elsewhere is gone at the next 60 s reconcile, socket connected", async () => {
		const h = await mount();
		expect(ids(h.current.value?.snapshot.recent.value)).toEqual(["s1", "s2", "s3"]);
		expect(held.some((x) => x.ms === RECONCILE_MS)).toBe(true);
		server = ["s1", "s3"];
		await fireIntervals(RECONCILE_MS);
		expect(ids(h.current.value?.snapshot.recent.value)).toEqual(["s1", "s3"]);
		await h.unmount();
	});

	test("nothing is read between reconciles, and a hidden tab doesn't read at all", async () => {
		const h = await mount();
		const before = urls.length;
		await flush(20);
		expect(urls.length).toBe(before);
		await h.unmount();
	});

	test("a reconnect re-reads all four lists at once and shows what was missed", async () => {
		const h = await mount();
		const before = urls.length;
		server = ["s1", "s2", "s3", "s4"];
		await reconnect();
		const after = urls.slice(before);
		expect(after.filter((u) => u.includes("operational=waiting")).length).toBe(1);
		expect(after.filter((u) => u.includes("operational=error")).length).toBe(1);
		expect(after.filter((u) => u.includes("/sessions/stats")).length).toBe(1);
		expect(
			after.filter((u) => u.includes("/sessions?") && !u.includes("operational=")).length,
		).toBe(1);
		expect(ids(h.current.value?.snapshot.recent.value)).toEqual(["s1", "s2", "s3", "s4"]);
		await h.unmount();
	});

	test("while the list is closed neither a reconnect nor the interval reads", async () => {
		const h = renderHook((active: boolean) => useSessionList(active), false);
		await h.render(false);
		await flush();
		const before = urls.length;
		await reconnect();
		await fireIntervals(RECONCILE_MS);
		expect(urls.length).toBe(before);
		await h.unmount();
	});
});

describe("the project tree", () => {
	async function mount() {
		const h = renderHook((active: boolean) => useSessionTree(active), true);
		await h.render(true);
		await flush();
		await act(async () => {
			h.current.value?.controller.expand("p1");
		});
		await flush();
		return h;
	}

	test("a session deleted elsewhere is gone from an open project at the next 60 s reconcile", async () => {
		const h = await mount();
		expect(ids(h.current.value?.snapshot.nodes.p1?.rows)).toEqual(["s1", "s2", "s3"]);
		server = ["s1", "s3"];
		await fireIntervals(RECONCILE_MS);
		expect(ids(h.current.value?.snapshot.nodes.p1?.rows)).toEqual(["s1", "s3"]);
		await h.unmount();
	});

	test("a reconnect re-reads the projects and every open project", async () => {
		const h = await mount();
		const before = urls.length;
		server = ["s9", "s1", "s2", "s3"];
		await reconnect();
		const after = urls.slice(before);
		expect(after.filter((u) => u.includes("/projects/summary")).length).toBe(1);
		expect(after.filter((u) => u.includes("projectId=p1")).length).toBe(1);
		expect(ids(h.current.value?.snapshot.nodes.p1?.rows)).toEqual(["s9", "s1", "s2", "s3"]);
		await h.unmount();
	});
});
