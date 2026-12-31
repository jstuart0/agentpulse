/**
 * The settle window through its interface: a manual scheduler, an injected row read, queue probe and sink.
 * Nothing waits on a real timer except the one test of the default scheduler adapter, which polls the next tick.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { manualScheduler } from "../../test-utils/manual-scheduler.js";
import {
	MAX_CANDIDATES,
	type PendingClass,
	RETRY_AFTER_MS,
	type SettleRowState,
	type SettledInfo,
	_candidateCountForTest,
	_resetTurnSettleForTest,
	_turnSettleIdleForTest,
	cancelSettle,
	classifyPending,
	configureTurnSettle,
	flushSettle,
	noteStop,
	setTurnSettledListener,
	startTurnSettle,
} from "./turn-settle.js";

const SETTLE = 30_000;
const PENDING = 600_000;
const STOP_AT = "2026-01-01T00:00:00.000Z";

const validRow = (over: Partial<SettleRowState> = {}): SettleRowState => ({
	isWorking: false,
	lastAgentTurnCompletedAt: STOP_AT,
	lastUserAcknowledgedAt: null,
	status: "active",
	isArchived: false,
	hasOpenWait: false,
	...over,
});

interface Harness {
	clock: ReturnType<typeof manualScheduler>;
	settled: SettledInfo[];
	/** Whether `stillValid()` held at the moment each push was handed over. */
	validAtHandover: boolean[];
	/** When set, a push stays "being delivered" until this resolves. */
	delivery: { gate: Promise<undefined> | null };
	reads: string[];
	busy: Set<string> | "all";
	row: { current: SettleRowState | null };
	result: { current: "retry" | undefined };
	logs: { message: string; fields?: Record<string, unknown> }[];
	wallClock: { ms: number };
}

function setup(over: { settleMs?: number; pendingSettleMs?: number } = {}): Harness {
	const clock = manualScheduler();
	const harness: Harness = {
		clock,
		settled: [],
		validAtHandover: [],
		delivery: { gate: null },
		reads: [],
		busy: new Set(),
		row: { current: validRow() },
		result: { current: undefined },
		logs: [],
		wallClock: { ms: 0 },
	};
	configureTurnSettle({
		settleMs: over.settleMs ?? SETTLE,
		pendingSettleMs: over.pendingSettleMs ?? PENDING,
		scheduler: clock.scheduler,
		readSettleState: async (sessionId) => {
			harness.reads.push(sessionId);
			return harness.row.current;
		},
		isIngestBusy: (sessionId) => harness.busy === "all" || harness.busy.has(sessionId),
		onSettled: (info) => {
			harness.settled.push(info);
			harness.validAtHandover.push(info.stillValid());
			return harness.delivery.gate ?? harness.result.current;
		},
		now: () => harness.wallClock.ms,
		logger: {
			info: () => undefined,
			warn: (message, fields) => void harness.logs.push({ message, fields }),
		},
	});
	return harness;
}

const stop = (pending: PendingClass = "none", turnKey = "e1") => ({
	stopAt: STOP_AT,
	turnKey,
	pending,
});

beforeEach(_resetTurnSettleForTest);
afterEach(_resetTurnSettleForTest);

describe("the window", () => {
	test("fires once at exactly settleMs, not at settleMs-1, and never twice", async () => {
		const h = setup();
		noteStop("s1", stop());
		await h.clock.advance(SETTLE - 1);
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(1);
		expect(h.settled).toHaveLength(1);
		expect(h.settled[0]).toMatchObject({ sessionId: "s1", turnKey: "e1", attempt: 1 });
		await h.clock.advance(PENDING * 2);
		expect(h.settled).toHaveLength(1);
	});

	test("a re-arm at +20s fires once at +50s and not at +30s", async () => {
		const h = setup();
		noteStop("s1", stop("none", "e1"));
		await h.clock.advance(20_000);
		noteStop("s1", stop("none", "e2"));
		await h.clock.advance(10_000);
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(19_999);
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(1);
		expect(h.settled.map((s) => s.turnKey)).toEqual(["e2"]);
	});

	test("cancel then advance past the window fires nothing", async () => {
		const h = setup();
		noteStop("s1", stop());
		cancelSettle("s1");
		await h.clock.advance(PENDING * 2);
		expect(h.settled).toHaveLength(0);
		expect(h.reads).toHaveLength(0);
	});

	test("a stale generation never fires", async () => {
		const h = setup();
		let release: (row: SettleRowState) => void = () => undefined;
		const gate = new Promise<SettleRowState>((resolve) => {
			release = resolve;
		});
		let first = true;
		configureTurnSettle({
			settleMs: SETTLE,
			pendingSettleMs: PENDING,
			scheduler: h.clock.scheduler,
			readSettleState: async () => {
				if (!first) return validRow();
				first = false;
				return gate;
			},
			isIngestBusy: () => false,
			onSettled: (info) => void h.settled.push(info),
		});
		noteStop("s1", stop("none", "old"));
		await h.clock.advance(SETTLE); // the first generation is now inside its row read
		noteStop("s1", stop("none", "new")); // a newer Stop supersedes it
		release(validRow());
		await _turnSettleIdleForTest();
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(SETTLE);
		expect(h.settled.map((s) => s.turnKey)).toEqual(["new"]);
	});

	test("a busy ingest queue re-arms, and gives up after 15", async () => {
		const h = setup();
		h.busy = "all";
		noteStop("s1", stop());
		await h.clock.advance(SETTLE + 2_000 * 15 - 1);
		expect(h.reads).toHaveLength(0);
		expect(_candidateCountForTest()).toBe(1); // 15 re-arms made, still trying
		await h.clock.advance(1);
		expect(_candidateCountForTest()).toBe(0); // the 16th busy answer gives up
		expect(h.settled).toHaveLength(0);

		// Positive control: the queue drains after three re-arms and the push goes.
		h.busy = new Set(["s2"]);
		noteStop("s2", stop());
		await h.clock.advance(SETTLE + 4_000);
		h.busy = new Set();
		await h.clock.advance(2_000);
		expect(h.settled.map((s) => s.sessionId)).toEqual(["s2"]);
	});

	test("off arms nothing", async () => {
		const h = setup();
		configureTurnSettle(null);
		noteStop("s1", stop());
		flushSettle("s1");
		cancelSettle("s1");
		await h.clock.advance(PENDING * 2);
		expect(_candidateCountForTest()).toBe(0);
		expect(h.settled).toHaveLength(0);
		expect(h.clock.pending()).toBe(0);
	});

	test("the real scheduler adapter fires on the next tick at settleMs 0", async () => {
		const settled: SettledInfo[] = [];
		configureTurnSettle({
			settleMs: 0,
			pendingSettleMs: 0,
			readSettleState: async () => validRow(),
			isIngestBusy: () => false,
			onSettled: (info) => void settled.push(info),
		});
		noteStop("s1", stop());
		expect(settled).toHaveLength(0); // never synchronous
		for (let i = 0; i < 100 && settled.length === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			await _turnSettleIdleForTest();
		}
		expect(settled).toHaveLength(1);
	});
});

describe("pending work", () => {
	test("agent work arms the pending window; shells only arm the normal window", async () => {
		expect(classifyPending({ background_tasks: [{ type: "subagent" }], session_crons: [] })).toBe(
			"agent_work",
		);
		expect(
			classifyPending({
				background_tasks: [{ type: "shell" }, { type: "monitor" }],
				session_crons: [],
			}),
		).toBe("shells");
		const h = setup();
		noteStop(
			"agent",
			stop(classifyPending({ background_tasks: [{ type: "subagent" }], session_crons: [] })),
		);
		noteStop(
			"shell",
			stop(classifyPending({ background_tasks: [{ type: "shell" }], session_crons: [] })),
		);
		await h.clock.advance(SETTLE);
		expect(h.settled.map((s) => s.sessionId)).toEqual(["shell"]);
		await h.clock.advance(PENDING - SETTLE - 1);
		expect(h.settled).toHaveLength(1);
		await h.clock.advance(1);
		expect(h.settled.map((s) => s.sessionId)).toEqual(["shell", "agent"]);
	});

	test("crons arm the pending window", () => {
		expect(classifyPending({ background_tasks: [], session_crons: [{ id: "c" }] })).toBe(
			"agent_work",
		);
		expect(classifyPending({ session_crons: ["x"] })).toBe("agent_work");
		expect(classifyPending({ background_tasks: [], session_crons: [] })).toBe("none");
	});

	test("unknown and malformed fields: `{}`, a string, undefined, null each arm the normal window; `[null]` arms the pending window; nothing throws", () => {
		for (const bad of [{}, "x", undefined, null, 7]) {
			expect(classifyPending({ background_tasks: bad, session_crons: [] })).toBe("unknown");
			expect(classifyPending({ background_tasks: [], session_crons: bad })).toBe("unknown");
		}
		for (const payload of [undefined, null, "Stop", 3, {}, []]) {
			expect(classifyPending(payload)).toBe("unknown");
		}
		expect(classifyPending({ background_tasks: [null], session_crons: [] })).toBe("agent_work");
		expect(classifyPending({ background_tasks: [{}], session_crons: [] })).toBe("agent_work");
		expect(classifyPending({ background_tasks: [{ type: "teammate" }], session_crons: [] })).toBe(
			"agent_work",
		);
	});

	test("Stop(empty) then Stop(pending): only the pending window applies", async () => {
		const h = setup();
		noteStop("s1", stop("none", "e1"));
		await h.clock.advance(10_000);
		noteStop("s1", stop("agent_work", "e2"));
		await h.clock.advance(SETTLE);
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(PENDING - SETTLE - 1);
		expect(h.settled).toHaveLength(0);
		await h.clock.advance(1);
		expect(h.settled.map((s) => s.turnKey)).toEqual(["e2"]);
	});
});

describe("flush and the row check", () => {
	test("flush fires now, skips the queue probe, and allows a completed status", async () => {
		const h = setup();
		h.busy = "all";
		h.row.current = validRow({ status: "completed" });
		noteStop("s1", stop("agent_work"));
		flushSettle("s1");
		await _turnSettleIdleForTest();
		expect(h.settled).toHaveLength(1);
		expect(h.validAtHandover).toEqual([true]); // the queue is busy with the SessionEnd itself
		await h.clock.advance(PENDING);
		expect(h.settled).toHaveLength(1);

		// A completed session that wasn't flushed is not pushed about.
		noteStop("s2", stop());
		await h.clock.advance(SETTLE);
		h.busy = new Set();
		await h.clock.advance(2_000);
		expect(h.settled.map((s) => s.sessionId)).toEqual(["s1"]);
	});

	test("the row check rejects working, acknowledged, an open wait, archived, failed, and a Stop older than stopAt (a later one is accepted, punch list 1)", async () => {
		const rejected: [string, Partial<SettleRowState> | null][] = [
			["working", { isWorking: true }],
			["acknowledged at the stop", { lastUserAcknowledgedAt: STOP_AT }],
			["acknowledged after the stop", { lastUserAcknowledgedAt: "2026-01-01T00:00:05.000Z" }],
			["an open wait", { hasOpenWait: true }],
			["archived", { isArchived: true }],
			["failed", { status: "failed" }],
			["completed", { status: "completed" }],
			["an older stop", { lastAgentTurnCompletedAt: "2025-12-31T23:59:59.000Z" }],
			["no stop recorded", { lastAgentTurnCompletedAt: null }],
			["the session is gone", null],
		];
		for (const [label, over] of rejected) {
			const h = setup();
			h.row.current = over === null ? null : validRow(over);
			noteStop("s1", stop());
			await h.clock.advance(SETTLE);
			expect([label, h.settled.length]).toEqual([label, 0]);
		}
	});

	test("a redelivered Stop inside the window still settles exactly once (a later stamp is not a different turn)", async () => {
		const h = setup();
		noteStop("s1", stop("none", "e1"));
		h.row.current = validRow({ lastAgentTurnCompletedAt: "2026-01-01T00:00:12.000Z" });
		await h.clock.advance(SETTLE);
		expect(h.settled).toHaveLength(1);
		await h.clock.advance(PENDING);
		expect(h.settled).toHaveLength(1);

		// The acknowledgement before the stop is fine; one after it is not.
		h.row.current = validRow({ lastUserAcknowledgedAt: "2025-12-31T23:59:00.000Z" });
		noteStop("s2", stop());
		await h.clock.advance(SETTLE);
		expect(h.settled).toHaveLength(2);
	});

	test("stillValid turns false when a prompt is enqueued after the queue probe, during the row read", async () => {
		const h = setup();
		configureTurnSettle({
			settleMs: SETTLE,
			pendingSettleMs: PENDING,
			scheduler: h.clock.scheduler,
			readSettleState: async (sessionId) => {
				h.busy = new Set([sessionId]); // the prompt lands while the row is being read
				return validRow();
			},
			isIngestBusy: (sessionId) => h.busy === "all" || h.busy.has(sessionId),
			onSettled: (info) => {
				h.settled.push(info);
				h.validAtHandover.push(info.stillValid());
				return undefined;
			},
		});
		noteStop("s1", stop());
		await h.clock.advance(SETTLE);
		expect(h.settled).toHaveLength(1);
		expect(h.validAtHandover).toEqual([false]);
	});

	test("stillValid turns false once the candidate is cancelled or replaced while the push is being delivered", async () => {
		const h = setup();
		h.delivery.gate = new Promise<undefined>(() => undefined); // a delivery that never finishes
		noteStop("s1", stop("none", "e1"));
		await h.clock.advance(SETTLE);
		const first = h.settled[0] as SettledInfo;
		expect(first.stillValid()).toBe(true);
		noteStop("s1", stop("none", "e2"));
		expect(first.stillValid()).toBe(false);
		await h.clock.advance(SETTLE);
		const second = h.settled[1] as SettledInfo;
		expect(second.stillValid()).toBe(true);
		cancelSettle("s1");
		expect(second.stillValid()).toBe(false);
	});

	test("noteStop and cancel do no I/O", async () => {
		const h = setup();
		noteStop("s1", stop());
		cancelSettle("s1");
		noteStop("s1", stop());
		flushSettle("nobody");
		expect(h.reads).toHaveLength(0);
		await h.clock.advance(SETTLE);
		expect(h.reads).toEqual(["s1"]);
	});
});

describe("bounds, retry and the drop log", () => {
	test("past the bound the oldest is dropped, the 10,001st fires, and a re-arm doesn't evict", async () => {
		const h = setup();
		for (let i = 0; i < MAX_CANDIDATES; i++) noteStop(`s${i}`, stop());
		noteStop("s1", stop("none", "again")); // a re-arm at the bound
		expect(_candidateCountForTest()).toBe(MAX_CANDIDATES);
		noteStop(`s${MAX_CANDIDATES}`, stop()); // the 10,001st
		expect(_candidateCountForTest()).toBe(MAX_CANDIDATES);
		await h.clock.advance(SETTLE);
		const fired = new Set(h.settled.map((s) => s.sessionId));
		expect(fired.size).toBe(MAX_CANDIDATES);
		expect(fired.has("s0")).toBe(false); // the oldest was dropped
		expect(fired.has("s1")).toBe(true); // the re-armed one stayed
		expect(fired.has(`s${MAX_CANDIDATES}`)).toBe(true);
	});

	test("a retry result is retried once after 15s", async () => {
		const h = setup();
		h.result.current = "retry";
		noteStop("s1", stop());
		await h.clock.advance(SETTLE);
		expect(h.settled.map((s) => s.attempt)).toEqual([1]);
		await h.clock.advance(RETRY_AFTER_MS - 1);
		expect(h.settled).toHaveLength(1);
		await h.clock.advance(1);
		expect(h.settled.map((s) => s.attempt)).toEqual([1, 2]);
		await h.clock.advance(PENDING * 2);
		expect(h.settled).toHaveLength(2); // asked to retry again: not a third time
	});

	test("a retry waiting out its 15s is dropped when the session moves on", async () => {
		const h = setup();
		h.result.current = "retry";
		noteStop("s1", stop());
		await h.clock.advance(SETTLE);
		cancelSettle("s1");
		await h.clock.advance(RETRY_AFTER_MS * 2);
		expect(h.settled).toHaveLength(1);
	});

	test("the drop log is paced by an injected clock", async () => {
		const h = setup();
		for (let i = 0; i < MAX_CANDIDATES; i++) noteStop(`s${i}`, stop());
		const logged = () => h.logs.filter((l) => l.message === "settle: dropped");
		noteStop("extra-1", stop()); // drop 1, logged at once
		expect(logged().map((l) => l.fields)).toEqual([{ reason: "overflow", count: 1 }]);
		h.wallClock.ms = 5_000;
		noteStop("extra-2", stop()); // drop 2, inside the pacing window
		expect(logged()).toHaveLength(1);
		h.wallClock.ms = 10_000;
		noteStop("extra-3", stop()); // drop 3, the window has passed: the two unlogged ones go out together
		expect(logged().map((l) => l.fields)).toEqual([
			{ reason: "overflow", count: 1 },
			{ reason: "overflow", count: 2 },
		]);
	});
});

describe("the web frame listener (the production handover, not a stand-in sink)", () => {
	function start(readRow: (sessionId: string, busy: Set<string>) => SettleRowState) {
		const clock = manualScheduler();
		const busy = new Set<string>();
		const heard: string[] = [];
		setTurnSettledListener((sessionId) => heard.push(sessionId));
		startTurnSettle({
			scheduler: clock.scheduler,
			isIngestBusy: (sessionId) => busy.has(sessionId),
			readSettleState: async (sessionId) => readRow(sessionId, busy),
		});
		return { clock, heard };
	}

	test("a valid settled turn is announced once", async () => {
		const { clock, heard } = start(() => validRow());
		noteStop("s1", stop());
		await clock.advance(SETTLE);
		await _turnSettleIdleForTest();
		expect(heard).toEqual(["s1"]);
	});

	test("a prompt queued during the row read is not announced (the turn moved on)", async () => {
		const { clock, heard } = start((sessionId, busy) => {
			busy.add(sessionId); // the prompt lands while the row is being read
			return validRow();
		});
		noteStop("s1", stop());
		await clock.advance(SETTLE);
		await _turnSettleIdleForTest();
		expect(heard).toEqual([]);
	});
});
