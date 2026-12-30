import { describe, expect, test } from "bun:test";
import type { Session } from "../../../../shared/types.js";
import {
	type Fetchers,
	LIVE_REFRESH_MS,
	type StatsRead,
	createSessionListController,
} from "./session-list-controller.js";
import { type Deferred, deferred, row, tick } from "./session-list-test-utils.js";

type Reads = Record<"waiting" | "error" | "recent", Deferred<Session[]>> & {
	stats: Deferred<StatsRead>;
};

/** Fetchers whose four reads answer when the test says so, and a record of how many times each was asked. */
function manualFetchers() {
	const asked: Reads[] = [];
	const fetchers: Fetchers = {
		waiting: () => next("waiting").promise,
		error: () => next("error").promise,
		recent: () => next("recent").promise,
		stats: () => next("stats").promise,
	};
	const counts = { waiting: 0, error: 0, recent: 0, stats: 0 };
	function next(name: keyof typeof counts): Deferred<never> {
		const index = counts[name]++;
		asked[index] ??= {
			waiting: deferred(),
			error: deferred(),
			recent: deferred(),
			stats: deferred(),
		};
		return asked[index]?.[name] as unknown as Deferred<never>;
	}
	return { fetchers, asked, counts };
}

/** A fetchers set per scope: `a` and `b` each ask four fresh reads. */
function scopes() {
	return { a: manualFetchers(), b: manualFetchers(), a2: manualFetchers() };
}

const answerAll = (reads: Reads, rows: Session[], stats: StatsRead = { truncated: false }) => {
	reads.waiting.resolve(rows);
	reads.error.resolve([]);
	reads.recent.resolve([]);
	reads.stats.resolve(stats);
};

describe("stale answers (generation, not key equality)", () => {
	test("a delayed success for scope A arriving after the switch to B is not shown", async () => {
		const { a, b } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		c.setKey("B", b.fetchers);
		answerAll(a.asked[0] as Reads, [row("from-a", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value).toBeNull();
		answerAll(b.asked[0] as Reads, [row("from-b", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value?.map((r) => r.sessionId)).toEqual(["from-b"]);
	});

	test("a delayed failure for A after the switch to B shows no error", async () => {
		const { a, b } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		c.setKey("B", b.fetchers);
		(a.asked[0] as Reads).waiting.reject(new Error("boom"));
		await tick();
		expect(c.getSnapshot().waiting.status).toBe("loading");
		expect(c.getSnapshot().waiting.error).toBeNull();
	});

	test("A, B, A with the first A's answer arriving last is dropped", async () => {
		const { a, b, a2 } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		c.setKey("B", b.fetchers);
		c.setKey("A", a2.fetchers);
		expect(c.getSnapshot().generation).toBe(3);
		answerAll(a2.asked[0] as Reads, [row("second-a", "waiting")]);
		await tick();
		answerAll(a.asked[0] as Reads, [row("first-a", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value?.map((r) => r.sessionId)).toEqual(["second-a"]);
	});

	test("A, B, A with the first A's answer arriving before the second A's is dropped too", async () => {
		const { a, b, a2 } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		c.setKey("B", b.fetchers);
		c.setKey("A", a2.fetchers);
		answerAll(a.asked[0] as Reads, [row("first-a", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value).toBeNull();
		expect(c.getSnapshot().waiting.status).toBe("loading");
		answerAll(a2.asked[0] as Reads, [row("second-a", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value?.map((r) => r.sessionId)).toEqual(["second-a"]);
	});

	test("a new key clears the rows and shows loading until the new answers land", async () => {
		const { a, b } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		answerAll(a.asked[0] as Reads, [row("x", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.status).toBe("ready");
		c.setKey("B", b.fetchers);
		const s = c.getSnapshot();
		expect([s.waiting.status, s.error.status, s.recent.status, s.stats.status]).toEqual([
			"loading",
			"loading",
			"loading",
			"loading",
		]);
		expect(s.waiting.value).toBeNull();
	});

	test("the same key again changes nothing", () => {
		const { a } = scopes();
		const c = createSessionListController();
		c.setKey("A", a.fetchers);
		c.setKey("A", a.fetchers);
		expect(c.getSnapshot().generation).toBe(1);
		expect(a.counts.waiting).toBe(1);
	});

	test("a viewer change (a different key) clears the rows", async () => {
		const { a, b } = scopes();
		const c = createSessionListController();
		c.setKey('["u1","scope"]', a.fetchers);
		answerAll(a.asked[0] as Reads, [row("private", "waiting")]);
		await tick();
		c.setKey('["u2","scope"]', b.fetchers);
		expect(c.getSnapshot().waiting.value).toBeNull();
	});
});

describe("overlapping refreshes within a generation", () => {
	test("a later-started answer applied first drops the earlier one", async () => {
		const m = manualFetchers();
		const c = createSessionListController();
		c.setKey("A", m.fetchers);
		answerAll(m.asked[0] as Reads, [row("initial", "waiting")]);
		await tick();
		c.refresh(["waiting"]);
		c.refresh(["waiting"]);
		(m.asked[2] as Reads).waiting.resolve([row("newest", "waiting")]);
		await tick();
		(m.asked[1] as Reads).waiting.resolve([row("older", "waiting")]);
		await tick();
		expect(c.getSnapshot().waiting.value?.map((r) => r.sessionId)).toEqual(["newest"]);
	});

	test("an older failure after a newer success reports nothing", async () => {
		const m = manualFetchers();
		const c = createSessionListController();
		c.setKey("A", m.fetchers);
		answerAll(m.asked[0] as Reads, []);
		await tick();
		c.refresh(["recent"]);
		c.refresh(["recent"]);
		(m.asked[2] as Reads).recent.resolve([row("ok")]);
		await tick();
		(m.asked[1] as Reads).recent.reject(new Error("late"));
		await tick();
		expect(c.getSnapshot().recent.status).toBe("ready");
		expect(c.getSnapshot().recent.value?.length).toBe(1);
	});

	test("a quiet refresh that fails keeps the rows on screen", async () => {
		const m = manualFetchers();
		const c = createSessionListController();
		c.setKey("A", m.fetchers);
		answerAll(m.asked[0] as Reads, [row("keep", "waiting")]);
		await tick();
		c.refresh(["waiting"]);
		(m.asked[1] as Reads).waiting.reject(new Error("blip"));
		await tick();
		expect(c.getSnapshot().waiting.status).toBe("ready");
		expect(c.getSnapshot().waiting.value?.[0]?.sessionId).toBe("keep");
	});

	test("a read that fails while loading is failed, with a plain sentence, and the others still land", async () => {
		const m = manualFetchers();
		const c = createSessionListController();
		c.setKey("A", m.fetchers);
		(m.asked[0] as Reads).waiting.reject(new Error("nope"));
		(m.asked[0] as Reads).recent.resolve([row("r")]);
		await tick();
		const s = c.getSnapshot();
		expect(s.waiting.status).toBe("failed");
		expect(typeof s.waiting.error).toBe("string");
		expect(s.recent.status).toBe("ready");
	});
});

describe("live changes", () => {
	function timers() {
		const calls: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
		return {
			calls,
			setTimer: (fn: () => void, ms: number) => {
				const call = { fn, ms, cancelled: false };
				calls.push(call);
				return () => {
					call.cancelled = true;
				};
			},
			fire: () => {
				for (const call of calls) if (!call.cancelled) call.fn();
			},
		};
	}

	async function loaded(rows: { waiting?: Session[]; recent?: Session[] }) {
		const m = manualFetchers();
		const t = timers();
		const c = createSessionListController({ setTimer: t.setTimer });
		c.setKey("A", m.fetchers);
		const first = m.asked[0] as Reads;
		first.waiting.resolve(rows.waiting ?? []);
		first.error.resolve([]);
		first.recent.resolve(rows.recent ?? []);
		first.stats.resolve({ truncated: false });
		await tick();
		return { m, t, c };
	}

	test("a known row whose state is unchanged is updated in place and asks for nothing", async () => {
		const { c, t, m } = await loaded({ recent: [row("a", "idle")] });
		c.applyLive({ ...row("a", "idle"), displayName: "renamed" });
		expect(c.getSnapshot().recent.value?.[0]?.displayName).toBe("renamed");
		expect(t.calls).toEqual([]);
		expect(m.counts.recent).toBe(1);
	});

	test("a known row that becomes waiting re-reads waiting and recent after a quiet moment", async () => {
		const { c, t, m } = await loaded({ recent: [row("a", "working")] });
		c.applyLive(row("a", "waiting"));
		expect(t.calls.at(-1)?.ms).toBe(LIVE_REFRESH_MS);
		expect(m.counts.waiting).toBe(1);
		t.fire();
		await tick();
		expect(m.counts.waiting).toBe(2);
		expect(m.counts.recent).toBe(2);
		expect(m.counts.error).toBe(2);
	});

	test("an unknown row asks for the recent page and the counts", async () => {
		const { c, t, m } = await loaded({});
		c.applyLive(row("new", "working"));
		t.fire();
		await tick();
		expect(m.counts.recent).toBe(2);
		expect(m.counts.stats).toBe(2);
		expect(m.counts.waiting).toBe(1);
	});

	test("a burst of changes costs one re-read", async () => {
		const { c, t, m } = await loaded({});
		for (const id of ["x", "y", "z"]) c.applyLive(row(id, "working"));
		t.fire();
		await tick();
		expect(m.counts.recent).toBe(2);
	});

	test("forget drops a row from every read", async () => {
		const { c } = await loaded({
			waiting: [row("gone", "waiting")],
			recent: [row("gone", "waiting")],
		});
		c.forget("gone");
		expect(c.getSnapshot().waiting.value).toEqual([]);
		expect(c.getSnapshot().recent.value).toEqual([]);
	});
});

describe("the page's own session", () => {
	test("is fetched by id, replaced when the id changes, and an old id's answer is dropped", async () => {
		const m = manualFetchers();
		const c = createSessionListController();
		c.setKey("A", m.fetchers);
		const one = deferred<Session>();
		const two = deferred<Session>();
		c.setCurrent("one", () => one.promise);
		c.setCurrent("two", () => two.promise);
		two.resolve(row("two", "working"));
		await tick();
		one.resolve(row("one", "idle"));
		await tick();
		expect(c.getSnapshot().current.value?.sessionId).toBe("two");
	});
});

describe("live rows against reads in flight, scope and search", () => {
	function timers() {
		let pendingFn: (() => void) | null = null;
		return {
			setTimer: (fn: () => void) => {
				pendingFn = fn;
				return () => {
					pendingFn = null;
				};
			},
			fire: () => {
				const fn = pendingFn;
				pendingFn = null;
				fn?.();
			},
			armed: () => pendingFn !== null,
		};
	}

	async function loaded(
		rows: Session[],
		rules?: Parameters<ReturnType<typeof createSessionListController>["setKey"]>[2],
	) {
		const m = manualFetchers();
		const t = timers();
		const c = createSessionListController({ setTimer: t.setTimer });
		c.setKey("A", m.fetchers, rules);
		const first = m.asked[0] as Reads;
		first.waiting.resolve([]);
		first.error.resolve([]);
		first.recent.resolve(rows);
		first.stats.resolve({ truncated: false });
		await tick();
		return { m, t, c };
	}

	test("a refresh starts, a live update lands, the older answer arrives: it is not applied, and a fresh read is scheduled", async () => {
		const { m, t, c } = await loaded([row("a", "idle")]);
		c.refresh(["recent"]);
		c.applyLive({ ...row("a", "idle"), displayName: "live name" });
		(m.asked[1] as Reads).recent.resolve([row("a", "idle")]);
		await tick();
		expect(c.getSnapshot().recent.value?.[0]?.displayName).toBe("live name");
		expect(t.armed()).toBe(true);
		t.fire();
		expect(m.counts.recent).toBe(3);
	});

	test("a refresh starts, the row is deleted, the older answer arrives: the row stays gone", async () => {
		const { m, t, c } = await loaded([row("a", "idle"), row("b", "idle")]);
		c.refresh(["recent"]);
		c.forget("a");
		(m.asked[1] as Reads).recent.resolve([row("a", "idle"), row("b", "idle")]);
		await tick();
		expect(c.getSnapshot().recent.value?.map((r) => r.sessionId)).toEqual(["b"]);
		expect(t.armed()).toBe(true);
	});

	test("a deletion with nothing in flight still asks again: a bounded read may now have room", async () => {
		const { m, t, c } = await loaded([row("a", "idle")]);
		c.forget("a");
		expect(t.armed()).toBe(true);
		t.fire();
		expect(m.counts.recent).toBe(2);
	});

	test("a row that changed machine or owner leaves a filtered list and the reads are asked again", async () => {
		const { m, t, c } = await loaded([row("a", "idle"), row("b", "idle")], {
			membership: (s) => (s.sessionId === "a" ? "out" : "in"),
		});
		c.applyLive(row("a", "idle"));
		expect(c.getSnapshot().recent.value?.map((r) => r.sessionId)).toEqual(["b"]);
		expect(t.armed()).toBe(true);
		t.fire();
		expect(m.counts.recent).toBe(2);
	});

	test("a row that isn't in scope and isn't shown changes nothing", async () => {
		const { t, c } = await loaded([row("b", "idle")], { membership: () => "out" });
		c.applyLive(row("zzz", "waiting"));
		expect(t.armed()).toBe(false);
	});

	test("a membership of unknown keeps the row", async () => {
		const { t, c } = await loaded([row("a", "idle")], { membership: () => "unknown" });
		c.applyLive({ ...row("a", "idle"), displayName: "x" });
		expect(c.getSnapshot().recent.value?.map((r) => r.sessionId)).toEqual(["a"]);
		expect(t.armed()).toBe(false);
	});

	test("while searching, a renamed known row can't be judged here: it stays and the reads are asked again", async () => {
		const { m, t, c } = await loaded([row("a", "idle")], { searching: true });
		c.applyLive({ ...row("a", "idle"), displayName: "something else" });
		expect(c.getSnapshot().recent.value?.[0]?.displayName).toBe("something else");
		expect(t.armed()).toBe(true);
		t.fire();
		expect(m.counts.recent).toBe(2);
	});

	test("without a search a rename asks for nothing", async () => {
		const { t, c } = await loaded([row("a", "idle")], { searching: false });
		c.applyLive({ ...row("a", "idle"), displayName: "something else" });
		expect(t.armed()).toBe(false);
	});
});
