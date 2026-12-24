import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageRouteBody } from "../../shared/agent-usage.js";
import {
	USAGE_LANE_LIMITS,
	type UsageLaneAnswer,
	createUsageLane,
	usageLaneFileName,
} from "./usage-lane.js";

let home: string;
let clock: number;
const T0 = Date.parse("2026-12-23T12:00:00Z");
const laneDir = () => join(home, ".agentpulse", "supervisor-outbox", "usage");
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "ap-lane-"));
	clock = T0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const body = (sessionId: string, runKey: string): UsageRouteBody =>
	({
		session_id: sessionId,
		usage: {
			v: 1,
			agent: "claude_code",
			accounting: "anthropic",
			merge: "additive",
			models: [{ model: "m", runKey, input: 1, cachedInput: 0, output: 1 }],
		},
	}) as unknown as UsageRouteBody;
const make = () => createUsageLane({ home, now: () => clock, random: () => 0, log: () => {} });
const io = (
	answer: UsageLaneAnswer | (() => UsageLaneAnswer),
	over: Record<string, unknown> = {},
) => {
	const sent: string[] = [];
	return {
		sent,
		io: {
			send: async (id: string, text: string) => {
				sent.push(id);
				return typeof answer === "function" ? answer() : answer;
			},
			decide: () => "send" as const,
			offers: () => true,
			...over,
		},
	};
};

describe("the usage lane", () => {
	test("creates nothing until the first write, then a 0700 directory and a 0600 file holding only ids and counts", () => {
		const lane = make();
		expect(existsSync(laneDir())).toBe(false);
		expect(lane.enqueue("s1", "a1", body("s1", "a1"))).toBe(true);
		expect(statSync(laneDir()).mode & 0o777).toBe(0o700);
		const file = join(laneDir(), usageLaneFileName("s1"));
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf-8")).not.toMatch(/prompt|text|content/);
	});

	test("a delivered entry is removed and the file goes", async () => {
		const lane = make();
		lane.enqueue("s1", "a1", body("s1", "a1"));
		const { io: i, sent } = io({ kind: "ok" });
		await lane.drain(i);
		expect(sent).toEqual(["s1"]);
		expect(readdirSync(laneDir())).toEqual([]);
	});

	test("429 / 5xx / no answer keep the entry with a backoff; Retry-After wins; other statuses drop it", async () => {
		const lane = make();
		lane.enqueue("s1", "a1", body("s1", "a1"));
		const retry = io({ kind: "retry", retryAfterMs: 120_000 });
		await lane.drain(retry.io);
		await lane.drain(retry.io);
		expect(retry.sent.length).toBe(1);
		clock += 119_000;
		await lane.drain(retry.io);
		expect(retry.sent.length).toBe(1);
		clock += 2_000;
		await lane.drain(retry.io);
		expect(retry.sent.length).toBe(2);
		clock += 4_000_000;
		await lane.drain(io({ kind: "drop" }).io);
		expect(lane.counters().usageLaneDropped).toBe(1);
		expect(lane.sessions()).toEqual([]);
	});

	test("64 entries a session: the 65th pushes out the oldest, counted", () => {
		const lane = make();
		for (let i = 0; i < 65; i++) lane.enqueue("s1", `a${i}`, body("s1", `a${i}`));
		const saved = JSON.parse(readFileSync(join(laneDir(), usageLaneFileName("s1")), "utf-8"));
		expect(saved.entries.length).toBe(USAGE_LANE_LIMITS.entriesPerSession);
		expect(saved.entries[0].actionId).toBe("a1");
		expect(lane.counters().usageLaneDropped).toBe(1);
	});

	test("entries older than 24 h are aged out before a send", async () => {
		const lane = make();
		lane.enqueue("s1", "a1", body("s1", "a1"));
		clock += USAGE_LANE_LIMITS.maxAgeMs + 1;
		const { io: i, sent } = io({ kind: "ok" });
		await lane.drain(i);
		expect(sent).toEqual([]);
		expect(lane.counters().usageLaneAged).toBe(1);
	});

	test("offers() false drops everything; an excluded session is purged uncounted", async () => {
		const lane = make();
		lane.enqueue("s1", "a1", body("s1", "a1"));
		lane.enqueue("s2", "b1", body("s2", "b1"));
		await lane.drain(
			io(
				{ kind: "ok" },
				{ offers: () => false, decide: (id: string) => (id === "s2" ? "excluded" : "send") },
			).io,
		);
		expect(readdirSync(laneDir())).toEqual([]);
		expect(lane.counters().usageLaneDropped).toBe(1);
	});

	test("invalid rules hold the lane: nothing is sent or removed", async () => {
		const lane = make();
		lane.enqueue("s1", "a1", body("s1", "a1"));
		const held = io({ kind: "ok" }, { decide: () => "blocked" });
		await lane.drain(held.io);
		expect(held.sent).toEqual([]);
		expect(readdirSync(laneDir()).length).toBe(1);
	});

	test("a restart reads what was kept; a corrupt or foreign file is removed and counted", async () => {
		make().enqueue("s1", "a1", body("s1", "a1"));
		writeFileSync(join(laneDir(), `u-${"0".repeat(32)}.json`), "not json", { mode: 0o600 });
		const lane = make();
		expect(lane.sessions()).toEqual(["s1"]);
		expect(lane.counters().usageLaneInvalid).toBe(1);
	});

	test("a directory others can write into disables the lane and nothing is read or written", () => {
		make().enqueue("s1", "a1", body("s1", "a1"));
		chmodSync(laneDir(), 0o777);
		const lane = make();
		expect(lane.sessions()).toEqual([]);
		expect(lane.enqueue("s2", "b1", body("s2", "b1"))).toBe(false);
		expect(lane.enabled).toBe(false);
		chmodSync(laneDir(), 0o700);
	});

	test("at most 10 sends a pass", async () => {
		const lane = make();
		for (let i = 0; i < 15; i++) lane.enqueue(`s${i}`, "a", body(`s${i}`, "a"));
		const { io: i, sent } = io({ kind: "ok" });
		await lane.drain(i);
		expect(sent.length).toBe(USAGE_LANE_LIMITS.sendsPerPass);
	});
});
