/**
 * The races the single-transaction design closes (parent Decisions 5 and 13). Runs on SQLite by default and on
 * Postgres under AGENTPULSE_TEST_BACKEND=postgres, where the one-time mutation proofs live: removing the advisory
 * lock fails "two concurrent additive reports", removing `FOR UPDATE` fails "an owner change committed after the
 * recheck's read".
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import "../db/__test_db.js";
import { parseUsageReport } from "../../shared/agent-usage.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { config } = await import("../config.js");
const { sessions, sessionUsage, sessionUsageRuns, managedSessions } = await import(
	"../db/schema/index.js"
);
const svc = await import("./session-usage.js");
const { isCleanIngestName } = await import("./ingest-redaction.js");

beforeAll(() => initializeDatabase());
const made: string[] = [];
async function seed(agentType = "claude_code"): Promise<string> {
	const id = `uc-${made.length}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(id);
	await getDb().insert(sessions).values({ sessionId: id, agentType, cwd: "/w" });
	return id;
}
afterEach(() => {
	svc._setBeforeUsageTransactionHookForTest(null);
	svc._setAfterRecheckHookForTest(null);
});
afterAll(async () => {
	if (made.length) await getDb().delete(sessions).where(inArray(sessions.sessionId, made));
});

// SQLite has one connection and refuses a second transaction opened inside the first, so these two run on Postgres.
const pgTest = config.dialect === "postgres" ? test : test.skip;
const NOW = Date.now();
function report(
	agent: "claude_code" | "codex_cli",
	merge: "additive" | "cumulative",
	runKey: string,
	input: number,
) {
	const r = parseUsageReport(
		{
			v: 1,
			agent,
			accounting: agent === "claude_code" ? "anthropic" : "openai",
			merge,
			models: [{ model: "claude-haiku-5-5", runKey, input, output: 1 }],
		},
		NOW,
		isCleanIngestName,
	);
	if (!("report" in r)) throw new Error("refused");
	return r.report;
}
const ING = { kind: "ingest", judgedOwnerUserId: null, judgedIngestKeyId: null } as const;
const rowsOf = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

describe("concurrent writers", () => {
	test("two concurrent additive reports both land in the one run row", async () => {
		const id = await seed();
		const send = (runKey: string) =>
			svc.recordUsage({
				sessionId: id,
				source: "claude_headless",
				report: report("claude_code", "additive", runKey, 10),
				nowMs: NOW,
				attribution: { kind: "managed", supervisorId: "h" },
			});
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: id, launchRequestId: "l", supervisorId: "h" });
		const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
		await seedOwnedLaunch(id, "h");
		await Promise.all(Array.from({ length: 8 }, (_, i) => send(`act-${i}`)));
		const rows = await rowsOf(id);
		expect(rows.length).toBe(1);
		expect(rows[0]?.inputTokens).toBe(80);
		// The row's estimated cost is derived from its total, so it must equal the cost of the same eight reports sent one at a time:
		// without the per-session lock two writers both price their own 10 against an empty row.
		const lone = await seed();
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: lone, launchRequestId: "l2", supervisorId: "h" });
		await seedOwnedLaunch(lone, "h");
		for (let n = 0; n < 8; n++) {
			await svc.recordUsage({
				sessionId: lone,
				source: "claude_headless",
				report: report("claude_code", "additive", `act-solo-${n}`, 10),
				nowMs: NOW,
				attribution: { kind: "managed", supervisorId: "h" },
			});
		}
		const expectedCost = (await rowsOf(lone))[0]?.estCostMicroUsd;
		expect(expectedCost).not.toBeNull();
		expect(rows[0]?.estCostMicroUsd).toBe(expectedCost ?? null);
		expect(
			(await getDb().select().from(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, id)))
				.length,
		).toBe(8);
	});
	test("the same additive run sent twice at once counts once", async () => {
		const id = await seed();
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: id, launchRequestId: "l", supervisorId: "h" });
		const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
		await seedOwnedLaunch(id, "h");
		const send = () =>
			svc.recordUsage({
				sessionId: id,
				source: "claude_headless",
				report: report("claude_code", "additive", "same", 10),
				nowMs: NOW,
				attribution: { kind: "managed", supervisorId: "h" },
			});
		await Promise.all([send(), send()]);
		expect((await rowsOf(id))[0]?.inputTokens).toBe(10);
	});
});

describe("ingest recheck under the lock", () => {
	test("a managed row created between the route's check and the transaction wins", async () => {
		const id = await seed("codex_cli");
		svc._setBeforeUsageTransactionHookForTest(async () => {
			await getDb()
				.insert(managedSessions)
				.values({ sessionId: id, launchRequestId: "l", supervisorId: "h" });
		});
		const r = await svc.recordUsage({
			sessionId: id,
			source: "codex_observer",
			report: report("codex_cli", "cumulative", "thread", 5),
			nowMs: NOW,
			attribution: ING,
		});
		expect(r).toMatchObject({ status: "refused", reason: "managed" });
	});
	test("an owner change committed after the recheck's read is serialized behind it (Postgres: FOR UPDATE)", async () => {
		const id = await seed("codex_cli");
		let ownerWrite: Promise<unknown> | null = null;
		const order: string[] = [];
		svc._setAfterRecheckHookForTest(() => {
			ownerWrite = Promise.resolve(
				getDb()
					.update(sessions)
					.set({ ownerUserId: "someone-else" })
					.where(eq(sessions.sessionId, id)),
			).then(() => {
				order.push("owner-write-committed");
			});
			// On Postgres the update must block on the row lock until the usage transaction ends.
			return config.dialect === "postgres" ? new Promise((r) => setTimeout(r, 300)) : undefined;
		});
		const done = svc.recordUsage({
			sessionId: id,
			source: "codex_observer",
			report: report("codex_cli", "cumulative", "thread", 5),
			nowMs: NOW,
			attribution: ING,
		});
		const res = await done;
		order.push("usage-committed");
		await ownerWrite;
		expect(res.status).toBe("recorded");
		if (config.dialect === "postgres") {
			// FOR UPDATE: the owner write waited for the usage transaction, so it committed second.
			expect(order).toEqual(["usage-committed", "owner-write-committed"]);
			// The write could not have committed before the usage row did; both are now visible and consistent.
			expect((await rowsOf(id)).length).toBe(1);
		}
	});

	pgTest(
		"a takeover's bind that starts after the recheck commits after the usage write (one per-session fence)",
		async () => {
			const id = await seed("codex_cli");
			const { claimObservedSession } = await import("./session-ownership.js");
			const { withTransaction } = await import("../db/with-transaction.js");
			const order: string[] = [];
			let bind: Promise<unknown> | null = null;
			svc._setAfterRecheckHookForTest(() => {
				const launchId = crypto.randomUUID();
				bind = withTransaction((tx) =>
					claimObservedSession(tx, {
						launch: {
							id: launchId,
							launchCorrelationId: id,
							agentType: "codex_cli",
							cwd: "/w",
							requestedLaunchMode: "headless",
							requestedSupervisorId: "h-bind",
							claimedBySupervisorId: "h-bind",
							status: "completed",
							metadata: { boundObservedSession: true },
						},
						managed: { sessionId: id, launchRequestId: launchId, supervisorId: "h-bind" },
					}),
				).then(() => {
					order.push("bind-committed");
				});
				return config.dialect === "postgres" ? new Promise((r) => setTimeout(r, 300)) : undefined;
			});
			const res = await svc.recordUsage({
				sessionId: id,
				source: "codex_observer",
				report: report("codex_cli", "cumulative", "thread", 5),
				nowMs: NOW,
				attribution: ING,
			});
			order.push("usage-committed");
			await bind;
			expect(res.status).toBe("recorded");
			expect(order).toEqual(["usage-committed", "bind-committed"]);
		},
	);

	pgTest("a release that starts after a managed write's recheck commits after it", async () => {
		const id = await seed("claude_code");
		const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
		const { releaseObservedBinding } = await import("./session-ownership.js");
		const { withTransaction } = await import("../db/with-transaction.js");
		const { launchId } = await seedOwnedLaunch(id, "h-rel", { takeover: true });
		await getDb()
			.insert(managedSessions)
			.values({ sessionId: id, launchRequestId: launchId, supervisorId: "h-rel" });
		const order: string[] = [];
		let release: Promise<unknown> | null = null;
		svc._setAfterRecheckHookForTest(() => {
			release = withTransaction((tx) =>
				releaseObservedBinding(tx, { sessionId: id, launchRequestId: launchId, reason: "test" }),
			).then(() => {
				order.push("release-committed");
			});
			return config.dialect === "postgres" ? new Promise((r) => setTimeout(r, 300)) : undefined;
		});
		const res = await svc.recordUsage({
			sessionId: id,
			source: "claude_headless",
			report: report("claude_code", "additive", "act-1", 5),
			nowMs: NOW,
			attribution: { kind: "managed", supervisorId: "h-rel" },
		});
		order.push("usage-committed");
		await release;
		expect(res.status).toBe("recorded");
		expect(order).toEqual(["usage-committed", "release-committed"]);
	});
});
