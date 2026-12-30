import { describe, expect, test } from "bun:test";
import type { Session } from "../../../../shared/types.js";
import { LIVE_REFRESH_MS } from "../session-list/session-list-controller.js";
import { type Deferred, deferred, row, tick } from "../session-list/session-list-test-utils.js";
import { MAX_EXPANDED } from "./list-mode.js";
import {
	type NodeRead,
	type TreeLoaders,
	createSessionTreeController,
} from "./session-tree-controller.js";
import type { ProjectRef } from "./session-tree-model.js";

const P = (id: string): ProjectRef => ({ id, name: `proj ${id}` });
const inP = (id: string, projectId: string | null, at = "2026-12-30 10:00:00"): Session =>
	({ ...row(id, "idle", at), projectId }) as Session;

/** Loaders whose reads answer when the test says so; every ask is recorded in order. */
function manual() {
	const projectAsks: Deferred<ProjectRef[]>[] = [];
	const nodeAsks: Record<string, Deferred<NodeRead>[]> = {};
	const loaders: TreeLoaders = {
		projects: () => {
			const d = deferred<ProjectRef[]>();
			projectAsks.push(d);
			return d.promise;
		},
		node: (id) => {
			const d = deferred<NodeRead>();
			const asks = nodeAsks[id] ?? [];
			nodeAsks[id] = asks;
			asks.push(d);
			return d.promise;
		},
	};
	return { loaders, projectAsks, nodeAsks };
}

/** A timer the test fires by hand. */
function manualTimer() {
	let fn: (() => void) | null = null;
	return {
		setTimer: (f: () => void) => {
			fn = f;
			return () => {
				fn = null;
			};
		},
		fire: () => {
			const f = fn;
			fn = null;
			f?.();
		},
		armed: () => fn !== null,
	};
}

const rowsOf = (c: ReturnType<typeof createSessionTreeController>, id: string) =>
	c.getSnapshot().nodes[id]?.rows?.map((r) => r.sessionId);

describe("lazy loading", () => {
	test("opening the tree asks for projects only; a node reads when it is opened, not before", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		expect(m.projectAsks.length).toBe(1);
		expect(Object.keys(m.nodeAsks)).toEqual([]);
		m.projectAsks[0]?.resolve([P("a"), P("b")]);
		await tick();
		expect(Object.keys(m.nodeAsks)).toEqual([]);
		c.expand("a");
		expect(m.nodeAsks.a?.length).toBe(1);
		expect(c.getSnapshot().nodes.a?.status).toBe("loading");
		m.nodeAsks.a?.[0]?.resolve({ rows: [inP("s1", "a")], total: 1 });
		await tick();
		expect(rowsOf(c, "a")).toEqual(["s1"]);
		expect(m.nodeAsks.b).toBeUndefined();
	});

	test("nodes left open last time read at once; a project that no longer exists is dropped from the open list", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders, ["a", "gone"]);
		expect(m.nodeAsks.a?.length).toBe(1);
		m.projectAsks[0]?.resolve([P("a")]);
		await tick();
		expect(c.getSnapshot().expanded).toEqual(["a"]);
	});

	test("closing keeps the rows; opening again shows them and reads quietly", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		m.nodeAsks.a?.[0]?.resolve({ rows: [inP("s1", "a")], total: 1 });
		await tick();
		c.collapse("a");
		c.expand("a");
		expect(c.getSnapshot().nodes.a?.status).toBe("ready");
		expect(rowsOf(c, "a")).toEqual(["s1"]);
		expect(m.nodeAsks.a?.length).toBe(2);
	});

	test("the list of open nodes is capped at 50, oldest dropped", () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		for (let i = 0; i < MAX_EXPANDED + 3; i++) c.expand(`p${i}`);
		const open = c.getSnapshot().expanded;
		expect(open.length).toBe(MAX_EXPANDED);
		expect(open[0]).toBe("p3");
	});

	test("a failed node read says so and Retry reads again; a quiet refresh that fails keeps the rows", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		m.nodeAsks.a?.[0]?.reject(new Error("boom"));
		await tick();
		expect(c.getSnapshot().nodes.a?.status).toBe("failed");
		c.refreshNode("a");
		m.nodeAsks.a?.[1]?.resolve({ rows: [inP("s1", "a")], total: 1 });
		await tick();
		expect(rowsOf(c, "a")).toEqual(["s1"]);
		c.refresh();
		m.nodeAsks.a?.[2]?.reject(new Error("again"));
		await tick();
		expect(rowsOf(c, "a")).toEqual(["s1"]);
		expect(c.getSnapshot().nodes.a?.status).toBe("ready");
	});
});

describe("stale answers (generation, not key equality)", () => {
	test("a delayed node success for scope A after the switch to B is not shown", async () => {
		const a = manual();
		const b = manual();
		const c = createSessionTreeController();
		c.setKey("A", a.loaders, ["x"]);
		c.setKey("B", b.loaders);
		a.nodeAsks.x?.[0]?.resolve({ rows: [inP("from-a", "x")], total: 1 });
		a.projectAsks[0]?.resolve([P("x")]);
		await tick();
		expect(c.getSnapshot().nodes.x?.rows).toBeNull();
		expect(c.getSnapshot().projects.value).toBeNull();
	});

	test("a delayed failure for A after the switch to B shows no error", async () => {
		const a = manual();
		const b = manual();
		const c = createSessionTreeController();
		c.setKey("A", a.loaders, ["x"]);
		c.setKey("B", b.loaders);
		a.nodeAsks.x?.[0]?.reject(new Error("boom"));
		a.projectAsks[0]?.reject(new Error("boom"));
		await tick();
		expect(c.getSnapshot().projects.status).toBe("loading");
		expect(c.getSnapshot().nodes.x?.status).toBe("loading");
	});

	test("A, B, A with the first A's answer arriving last, and also before the second A's, is dropped", async () => {
		for (const order of ["last", "before"] as const) {
			const a = manual();
			const b = manual();
			const a2 = manual();
			const c = createSessionTreeController();
			c.setKey("A", a.loaders, ["x"]);
			c.setKey("B", b.loaders);
			c.setKey("A", a2.loaders);
			expect(c.getSnapshot().generation).toBe(3);
			const second = () => a2.nodeAsks.x?.[0]?.resolve({ rows: [inP("second", "x")], total: 1 });
			const first = () => a.nodeAsks.x?.[0]?.resolve({ rows: [inP("first", "x")], total: 1 });
			if (order === "last") {
				second();
				await tick();
				first();
			} else {
				first();
				await tick();
				second();
			}
			await tick();
			expect(rowsOf(c, "x")).toEqual(["second"]);
		}
	});

	test("a viewer change (a new key) clears the rows", async () => {
		const a = manual();
		const c = createSessionTreeController();
		c.setKey("viewer-1", a.loaders, ["x"]);
		a.nodeAsks.x?.[0]?.resolve({ rows: [inP("mine", "x")], total: 1 });
		await tick();
		expect(rowsOf(c, "x")).toEqual(["mine"]);
		c.setKey("viewer-2", manual().loaders, []);
		expect(c.getSnapshot().nodes).toEqual({});
		expect(c.getSnapshot().expanded).toEqual([]);
	});

	test("within one generation overlapping reads of a node apply in applied order", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		c.refreshNode("a");
		m.nodeAsks.a?.[1]?.resolve({ rows: [inP("newer", "a")], total: 1 });
		await tick();
		m.nodeAsks.a?.[0]?.resolve({ rows: [inP("older", "a")], total: 1 });
		await tick();
		expect(rowsOf(c, "a")).toEqual(["newer"]);
	});
});

describe("live rows", () => {
	async function open(rows: Session[], total = rows.length, timer = manualTimer()) {
		const m = manual();
		const c = createSessionTreeController({ setTimer: timer.setTimer });
		c.setKey("K", m.loaders);
		c.expand("a");
		m.nodeAsks.a?.[0]?.resolve({ rows, total });
		await tick();
		return { c, m, timer };
	}

	test("a known row is replaced in place and nothing is re-read", async () => {
		const { c, m, timer } = await open([inP("s1", "a"), inP("s2", "a")]);
		c.applyLive({ ...inP("s2", "a"), displayName: "renamed" } as Session);
		expect(c.getSnapshot().nodes.a?.rows?.[1]?.displayName).toBe("renamed");
		expect(timer.armed()).toBe(false);
		expect(m.nodeAsks.a?.length).toBe(1);
	});

	test("an unknown row for an open node re-reads that node after a quiet moment, once for a burst", async () => {
		const { c, m, timer } = await open([inP("s1", "a")]);
		c.applyLive(inP("new1", "a"));
		c.applyLive(inP("new2", "a"));
		expect(m.nodeAsks.a?.length).toBe(1);
		timer.fire();
		expect(m.nodeAsks.a?.length).toBe(2);
		void LIVE_REFRESH_MS;
	});

	test("an unknown row for a closed node, or none, reads nothing", async () => {
		const { c, m, timer } = await open([inP("s1", "a")]);
		c.applyLive(inP("elsewhere", "b"));
		c.applyLive(inP("noproject", null));
		expect(timer.armed()).toBe(false);
		expect(m.nodeAsks.b).toBeUndefined();
	});

	test("an older row of a full node (below the cut) does not trigger a re-read", async () => {
		const { c, timer } = await open([inP("s1", "a", "2026-12-30 10:00:00")], 40);
		c.applyLive(inP("old", "a", "2026-12-29 09:00:00"));
		expect(timer.armed()).toBe(false);
		c.applyLive(inP("fresh", "a", "2026-12-30 11:00:00"));
		expect(timer.armed()).toBe(true);
	});

	test("a row that moved to another project leaves this node and both are read again", async () => {
		const { c, m, timer } = await open([inP("s1", "a")]);
		c.expand("b");
		m.nodeAsks.b?.[0]?.resolve({ rows: [], total: 0 });
		await tick();
		c.applyLive(inP("s1", "b"));
		expect(rowsOf(c, "a")).toEqual([]);
		timer.fire();
		expect(m.nodeAsks.a?.length).toBe(2);
		expect(m.nodeAsks.b?.length).toBe(2);
	});

	test("a live row for the page's own session replaces it", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.setCurrent("cur", async () => inP("cur", "a"));
		await tick();
		c.applyLive({ ...inP("cur", "a"), displayName: "live" } as Session);
		expect(c.getSnapshot().current?.displayName).toBe("live");
	});
});

describe("reconcile and gone sessions", () => {
	test("a session deleted by another client is gone from an open node by the next reconcile, socket or not", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		m.nodeAsks.a?.[0]?.resolve({ rows: [inP("s1", "a"), inP("s2", "a")], total: 2 });
		await tick();
		c.refresh();
		m.nodeAsks.a?.[1]?.resolve({ rows: [inP("s1", "a")], total: 1 });
		await tick();
		expect(rowsOf(c, "a")).toEqual(["s1"]);
	});

	test("reconcile reads the projects and only the open nodes", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		c.expand("b");
		c.collapse("b");
		c.refresh();
		expect(m.projectAsks.length).toBe(2);
		expect(m.nodeAsks.a?.length).toBe(2);
		expect(m.nodeAsks.b?.length).toBe(1);
	});

	test("the gone handling drops the row from every node and from the page's own slot", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.expand("a");
		m.nodeAsks.a?.[0]?.resolve({ rows: [inP("s1", "a"), inP("s2", "a")], total: 2 });
		await tick();
		c.forget("s1");
		expect(rowsOf(c, "a")).toEqual(["s2"]);
	});
});

describe("the page's own session", () => {
	test("its project is shown open once per session, for display only: closing it stays closed until another session is opened, and nothing is remembered", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		const load = async (id: string) => inP(id, id === "s-one" ? "a" : "b");
		const remembered = c.getSnapshot().expanded;
		c.setCurrent("s-one", load);
		await tick();
		expect(c.getSnapshot().autoOpened).toBe("a");
		expect(m.nodeAsks.a).toHaveLength(1);
		// The remembered list is the very array it was: nothing for a writer to save.
		expect(c.getSnapshot().expanded).toBe(remembered);
		c.collapse("a");
		c.refresh();
		await tick();
		expect(c.getSnapshot().autoOpened).toBeNull();
		expect(c.getSnapshot().expanded).toBe(remembered);
		c.setCurrent("s-two", load);
		await tick();
		expect(c.getSnapshot().autoOpened).toBe("b");
		expect(c.getSnapshot().expanded).toBe(remembered);
	});

	test("opening the page's own project by hand is the viewer's own choice and is remembered", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.setCurrent("s-one", async (id) => inP(id, "a"));
		await tick();
		c.expand("a");
		expect(c.getSnapshot().expanded).toEqual(["a"]);
		expect(c.getSnapshot().autoOpened).toBeNull();
		c.collapse("a");
		expect(c.getSnapshot().expanded).toEqual([]);
	});

	test("a session with no project opens nothing", async () => {
		const m = manual();
		const c = createSessionTreeController();
		c.setKey("K", m.loaders);
		c.setCurrent("s", async (id) => inP(id, null));
		await tick();
		expect(c.getSnapshot().expanded).toEqual([]);
		expect(c.getSnapshot().autoOpened).toBeNull();
	});
});

describe("live rows against reads in flight and scope", () => {
	async function open(rows: Session[], membership?: (s: Session) => "in" | "out" | "unknown") {
		const m = manual();
		const timer = manualTimer();
		const c = createSessionTreeController({ setTimer: timer.setTimer });
		c.setKey("K", m.loaders, undefined, membership);
		c.expand("a");
		m.nodeAsks.a?.[0]?.resolve({ rows, total: rows.length });
		await tick();
		return { c, m, timer };
	}

	test("a refresh starts, a live update lands, the older answer arrives: it is not applied, and the node is read again", async () => {
		const { c, m, timer } = await open([inP("s1", "a")]);
		c.refreshNode("a");
		c.applyLive({ ...inP("s1", "a"), displayName: "live name" } as Session);
		m.nodeAsks.a?.[1]?.resolve({ rows: [inP("s1", "a")], total: 1 });
		await tick();
		expect(c.getSnapshot().nodes.a?.rows?.[0]?.displayName).toBe("live name");
		expect(timer.armed()).toBe(true);
		timer.fire();
		expect(m.nodeAsks.a?.length).toBe(3);
	});

	test("a refresh starts, the row is deleted, the older answer arrives: the row stays gone", async () => {
		const { c, m, timer } = await open([inP("s1", "a"), inP("s2", "a")]);
		c.refreshNode("a");
		c.forget("s1");
		m.nodeAsks.a?.[1]?.resolve({ rows: [inP("s1", "a"), inP("s2", "a")], total: 2 });
		await tick();
		expect(rowsOf(c, "a")).toEqual(["s2"]);
		expect(timer.armed()).toBe(true);
	});

	test("a deletion with nothing in flight reads the node again", async () => {
		const { c, m, timer } = await open([inP("s1", "a")]);
		c.forget("s1");
		expect(timer.armed()).toBe(true);
		timer.fire();
		expect(m.nodeAsks.a?.length).toBe(2);
	});

	test("the page's own session: an older answer can't overwrite a live row", async () => {
		const m = manual();
		const timer = manualTimer();
		const c = createSessionTreeController({ setTimer: timer.setTimer });
		const reads: Deferred<Session>[] = [];
		c.setKey("K", m.loaders);
		c.setCurrent("s1", () => {
			const d = deferred<Session>();
			reads.push(d);
			return d.promise;
		});
		reads[0]?.resolve(inP("s1", null));
		await tick();
		c.refresh();
		c.applyLive({ ...inP("s1", null), displayName: "live" } as Session);
		reads[1]?.resolve(inP("s1", null));
		await tick();
		expect(c.getSnapshot().current?.displayName).toBe("live");
		timer.fire();
		expect(reads.length).toBe(3);
	});

	test("a row that left the owner or machine scope is dropped from its node and the node is read again", async () => {
		const { c, m, timer } = await open([inP("s1", "a"), inP("s2", "a")], (s) =>
			s.sessionId === "s1" ? "out" : "in",
		);
		c.applyLive(inP("s1", "a"));
		expect(rowsOf(c, "a")).toEqual(["s2"]);
		timer.fire();
		expect(m.nodeAsks.a?.length).toBe(2);
	});

	test("an out-of-scope row that isn't shown reads nothing", async () => {
		const { c, timer } = await open([inP("s1", "a")], () => "out");
		c.applyLive(inP("new", "a"));
		expect(timer.armed()).toBe(false);
	});
});
