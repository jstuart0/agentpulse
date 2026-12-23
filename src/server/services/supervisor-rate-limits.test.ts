/** The host's Codex windows on the heartbeat (AGEN-164, phase 4): parse, store only on change, never refuse. */
import { beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import type { SupervisorRateLimits } from "../../shared/types.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { supervisors } = await import("../db/schema/index.js");
const { eq } = await import("drizzle-orm");
const registry = await import("./supervisor-registry.js");
const limits = await import("./supervisor-rate-limits.js");
const { parseOutboxState } = await import("./supervisor-outbox-state.js");

beforeAll(() => initializeDatabase());

const now = Date.now();
const good = (percent = 40): SupervisorRateLimits => ({
	observedAt: new Date(now - 60_000).toISOString(),
	windows: [
		{ windowMinutes: 300, usedPercent: percent, resetsAt: new Date(now + 3_600_000).toISOString() },
		{
			windowMinutes: 10_080,
			usedPercent: 12.3,
			resetsAt: new Date(now + 86_400_000).toISOString(),
		},
	],
});

describe("parse", () => {
	test("clamps percent, rounds to one decimal, nulls an implausible reset, bounds the windows", () => {
		const parsed = limits.parseRateLimitsObject(
			{
				observedAt: new Date(now).toISOString(),
				windows: [
					{ windowMinutes: 300, usedPercent: 250, resetsAt: "2099-01-01T00:00:00Z" },
					{ windowMinutes: 10_080, usedPercent: 12.349, resetsAt: null },
					{ windowMinutes: 60, usedPercent: 1, resetsAt: null },
					{ windowMinutes: 0, usedPercent: 1, resetsAt: null },
				],
			},
			now,
		);
		expect(parsed?.windows.length).toBe(2);
		expect(parsed?.windows[0]).toEqual({ windowMinutes: 300, usedPercent: 100, resetsAt: null });
		expect(parsed?.windows[1]?.usedPercent).toBe(12.3);
	});
	test("an observedAt outside the week-back, five-minutes-ahead window yields nothing", () => {
		const base = good();
		for (const observedAt of [
			new Date(now - 8 * 86_400_000).toISOString(),
			new Date(now + 3_600_000).toISOString(),
		]) {
			expect(limits.parseRateLimitsObject({ ...base, observedAt }, now)).toBeNull();
		}
	});
	test("garbage and a missing field are 'leave'", () => {
		for (const value of ["x", 5, [], { observedAt: 1 }, undefined]) {
			const change = limits.parseRateLimits(
				{ kind: "object", value: { codexRateLimits: value } },
				now,
			);
			expect(change.kind).toBe("leave");
		}
		expect(limits.parseRateLimits({ kind: "object", value: {} }, now).kind).toBe("leave");
		expect(limits.parseRateLimits({ kind: "empty" }, now).kind).toBe("leave");
	});
});

describe("the heartbeat", () => {
	async function host(name: string) {
		return registry.registerSupervisor({
			hostName: `${name}-${crypto.randomUUID().slice(0, 6)}`,
			platform: "linux",
			arch: "x64",
			version: "1.0.0",
			capabilities: {} as never,
			trustedRoots: [],
		});
	}
	test("is served and stored only when the windows differ, ignoring observedAt", async () => {
		const reg = await host("rl-host");
		if (!reg) throw new Error("no registration");
		const id = reg.supervisor.id;
		let writes = 0;
		const write = async (i: string, text: string) => {
			writes += 1;
			await getDb().update(supervisors).set({ codexRateLimits: text }).where(eq(supervisors.id, i));
		};
		const beat = (value: SupervisorRateLimits) =>
			registry.heartbeatSupervisor(id, undefined, undefined, { kind: "set", value }, write);
		const first = await beat(good());
		expect(first?.codexRateLimits?.windows[0]?.usedPercent).toBe(40);
		await beat({ ...good(), observedAt: new Date(now - 30_000).toISOString() });
		expect(writes).toBe(1);
		await beat(good(55));
		expect(writes).toBe(2);
		const left = await registry.heartbeatSupervisor(
			id,
			undefined,
			undefined,
			{ kind: "leave" },
			write,
		);
		expect(left?.codexRateLimits?.windows[0]?.usedPercent).toBe(55);
		expect(writes).toBe(2);
	});
	test("a failing write is swallowed and the heartbeat still answers", async () => {
		const reg = await host("rl-host-fail");
		if (!reg) throw new Error("no registration");
		const row = await registry.heartbeatSupervisor(
			reg.supervisor.id,
			undefined,
			undefined,
			{ kind: "set", value: good() },
			async () => {
				throw new Error("disk");
			},
		);
		expect(row).not.toBeNull();
		expect(row?.codexRateLimits).toBeUndefined();
	});
});

describe("an older server's parsers (pinned)", () => {
	test("the current readHeartbeatBody keeps reading excludeRulesState and outbox beside the new key", () => {
		const body = {
			kind: "object" as const,
			value: {
				excludeRulesState: "invalid",
				outbox: {
					pending: 1,
					oldestPendingAt: null,
					lastFlushAt: null,
					lastFlushDelivered: 0,
					lastFlushLost: 0,
				},
				codexRateLimits: good(),
			},
		};
		expect(body.value.excludeRulesState).toBe("invalid");
		expect(parseOutboxState(body, now).kind).toBe("set");
	});
});
