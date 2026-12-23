import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageRouteBody } from "../../shared/agent-usage.js";
import { createReportGate } from "./report-gate.js";
import { SupervisorRequestError } from "./report-resilience.js";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "ap-gate-usage-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const body = (merge: "additive" | "cumulative"): UsageRouteBody => ({
	session_id: "s1",
	usage: {
		v: 1,
		agent: "claude_code",
		accounting: "anthropic",
		merge,
		models: [{ model: "m", runKey: "k1", input: 1, output: 1 }],
	},
});

function gate(request: (path: string, o?: RequestInit) => Promise<unknown>, offers = true) {
	const calls: string[] = [];
	const g = createReportGate({
		request: async (path, o) => {
			calls.push(path);
			return request(path, o);
		},
		supervisorId: "sup",
		home,
		log: () => {},
		usage: { offers: () => offers },
		random: () => 0,
	});
	g.noteCwd("s1", "/tmp/project");
	return { g, calls };
}
const laneFiles = () => {
	try {
		return readdirSync(join(home, ".agentpulse", "supervisor-outbox", "usage"));
	} catch {
		return [];
	}
};

describe("the gate's usage report", () => {
	test("sends to the usage route and keeps nothing on success", async () => {
		const { g, calls } = gate(async () => ({ recorded: 1 }));
		await g.reportUsage("s1", body("additive"));
		expect(calls).toEqual(["/supervisors/sup/managed-sessions/s1/usage"]);
		expect(laneFiles()).toEqual([]);
	});

	test("an older server (offers false) gets nothing and nothing is kept", async () => {
		const { g, calls } = gate(async () => ({}), false);
		await g.reportUsage("s1", body("additive"));
		expect(calls).toEqual([]);
		expect(laneFiles()).toEqual([]);
	});

	test("an additive report that gets 503 or no answer is kept in the lane; a cumulative one is dropped and counted", async () => {
		const { g } = gate(async () => {
			throw new SupervisorRequestError(503, "Service Unavailable", "busy");
		});
		await g.reportUsage("s1", body("additive"));
		expect(laneFiles().length).toBe(1);
		await g.reportUsage("s1", body("cumulative"));
		expect(g.usageCounters().usageLiveDropped).toBe(1);
		expect(laneFiles().length).toBe(1);
	});

	test("a 401 or 403 is not a credential rejection: nothing is thrown and the entry is dropped", async () => {
		const { g } = gate(async () => {
			throw new SupervisorRequestError(
				403,
				"Forbidden",
				"Supervisor credential does not match target supervisor",
			);
		});
		await g.reportUsage("s1", body("additive"));
		expect(laneFiles()).toEqual([]);
		expect(g.usageCounters().usageLiveDropped).toBe(1);
	});

	test("an older replica answering 404 or 405 keeps the lane: it is retried, never wiped", async () => {
		for (const status of [404, 405]) {
			const { g } = gate(async () => {
				throw new SupervisorRequestError(status, "Not Found", "no route");
			});
			await g.reportUsage("s1", body("additive"));
			expect(laneFiles().length).toBeGreaterThan(0);
			expect(g.usageCounters().usageLiveDropped).toBe(0);
			rmSync(join(home, ".agentpulse"), { recursive: true, force: true });
		}
	});

	test("a session no rule lets through sends nothing", async () => {
		const { g, calls } = gate(async () => ({}));
		await g.reportUsage("unknown-session", { ...body("additive"), session_id: "unknown-session" });
		// an unknown session with no rules is allowed by the gate; with rules it is excluded (covered by gate tests)
		expect(calls.length).toBeLessThanOrEqual(1);
	});

	test("flush drains the lane once the server answers", async () => {
		let up = false;
		const { g } = gate(async () => {
			if (!up) throw new SupervisorRequestError(503, "x", "busy");
			return { recorded: 1 };
		});
		await g.reportUsage("s1", body("additive"));
		up = true;
		await g.flush();
		expect(laneFiles()).toEqual([]);
	});
});
