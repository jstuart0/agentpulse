import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import "../db/__test_db.js";
import { markPassed } from "../test-utils/pass-log.js";

const { getDb, initializeDatabase } = await import("../db/client.js");
const { aiHitlRequests, sessions } = await import("../db/schema/index.js");
const {
	HITL_TTL_MS,
	claimHitl,
	expireOverdueHitl,
	getOpenHitlForProposal,
	getOpenHitlForSession,
	listAllOpenHitl,
	listOpenHitlForSessions,
	openHitlRequest,
	releaseHitlClaim,
} = await import("./ai/hitl-service.js");
const { openWatcherCondition, openWatcherSessionIds } = await import("./watcher-open.js");

const SESSION_IDS = [
	"w-open",
	"w-applied",
	"w-declined",
	"w-superseded",
	"w-timed-out",
	"w-overdue",
	"w-released",
	"w-none",
];

beforeAll(() => initializeDatabase());

beforeEach(async () => {
	await getDb().delete(aiHitlRequests).execute();
	await getDb().delete(sessions).execute();
	for (const id of SESSION_IDS) {
		await getDb()
			.insert(sessions)
			.values({ sessionId: id, agentType: "claude_code" })
			.onConflictDoNothing();
	}
});

async function setStatus(id: string, status: string) {
	await getDb().update(aiHitlRequests).set({ status }).where(eq(aiHitlRequests.id, id));
}

/** Opens one request per lifecycle state and returns the ids of the sessions that should read as open. */
async function seedLifecycle(): Promise<string[]> {
	const open = await openHitlRequest({ proposalId: "p-open", sessionId: "w-open" });
	const applied = await openHitlRequest({ proposalId: "p-applied", sessionId: "w-applied" });
	const declined = await openHitlRequest({ proposalId: "p-declined", sessionId: "w-declined" });
	await openHitlRequest({ proposalId: "p-sup-1", sessionId: "w-superseded" });
	await openHitlRequest({ proposalId: "p-sup-2", sessionId: "w-superseded" });
	await getDb().delete(aiHitlRequests).where(eq(aiHitlRequests.proposalId, "p-sup-2"));
	const timedOut = await openHitlRequest({ proposalId: "p-timed", sessionId: "w-timed-out" });
	await openHitlRequest({
		proposalId: "p-overdue",
		sessionId: "w-overdue",
		expiresAt: new Date(Date.now() - 60_000).toISOString(),
	});
	const claimed = await openHitlRequest({ proposalId: "p-rel", sessionId: "w-released" });
	const claim = await claimHitl({
		id: claimed.id,
		status: "applied",
		replyKind: "approve" as never,
	});
	expect(claim).not.toBeNull();
	expect(
		await releaseHitlClaim({
			id: claimed.id,
			sessionId: "w-released",
			claimedAt: (claim as { claimedAt: string }).claimedAt,
		}),
	).toBe(true);
	await setStatus(applied.id, "applied");
	await setStatus(declined.id, "declined");
	await setStatus(timedOut.id, "timed_out");
	expect(open.status).toBe("awaiting_reply");
	return ["w-open", "w-released"];
}

describe("watcher-open", () => {
	test("matches listAllOpenHitl over every lifecycle state", async () => {
		const expectedOpen = await seedLifecycle();
		const now = new Date();
		const found = await openWatcherSessionIds(SESSION_IDS, now);
		const listed = new Set((await listAllOpenHitl(100, 0)).map((r) => r.sessionId));
		expect(found).toEqual(listed);
		expect([...found].sort()).toEqual([...expectedOpen].sort());

		const viaCondition = await getDb()
			.select({ id: sessions.sessionId })
			.from(sessions)
			.where(openWatcherCondition(sql`${sessions.sessionId}`, now));
		expect(new Set(viaCondition.map((r) => r.id))).toEqual(listed);

		// Three readers agree, and the overdue-but-unswept request is closed to all of them.
		const bySession = new Set<string>();
		for (const id of SESSION_IDS) {
			if (await getOpenHitlForSession(id)) bySession.add(id);
		}
		const byList = new Set((await listOpenHitlForSessions(SESSION_IDS)).map((r) => r.sessionId));
		expect(bySession).toEqual(listed);
		expect(byList).toEqual(listed);
		expect(found.has("w-overdue")).toBe(false);
		expect(await getOpenHitlForSession("w-overdue")).toBeNull();

		// The fourth reader differs on purpose: a decision on an overdue request must find it to answer
		// `expired`. It agrees with the others everywhere else, so the overdue one is the whole difference.
		const byProposal = new Set<string>();
		for (const proposalId of [
			"p-open",
			"p-applied",
			"p-declined",
			"p-sup-1",
			"p-timed",
			"p-overdue",
			"p-rel",
		]) {
			const record = await getOpenHitlForProposal(proposalId);
			if (record) byProposal.add(record.sessionId);
		}
		expect(byProposal).toEqual(new Set([...listed, "w-overdue"]));

		// The sweep then closes the overdue row and changes nothing a reader saw.
		expect(await expireOverdueHitl()).toBe(1);
		expect(await openWatcherSessionIds(SESSION_IDS, new Date())).toEqual(listed);
		markPassed("watcher-open > matches listAllOpenHitl over every lifecycle state");
	});

	test("both created_at shapes", async () => {
		const longAgo = new Date(Date.now() - HITL_TTL_MS - 3_600_000);
		const iso = longAgo.toISOString();
		const space = `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
		const recent = new Date(Date.now() - 3_600_000).toISOString();
		const recentSpace = `${recent.slice(0, 10)} ${recent.slice(11, 19)}`;
		const seed = async (sessionId: string, createdAt: string) => {
			await getDb()
				.insert(aiHitlRequests)
				.values({
					proposalId: `p-${sessionId}`,
					sessionId,
					status: "awaiting_reply",
					expiresAt: null,
					createdAt,
					updatedAt: createdAt,
				});
		};
		await seed("w-open", iso);
		await seed("w-applied", space);
		await seed("w-declined", recent);
		await seed("w-superseded", recentSpace);
		const found = await openWatcherSessionIds(SESSION_IDS, new Date());
		expect([...found].sort()).toEqual(["w-declined", "w-superseded"]);
		const listed = new Set((await listAllOpenHitl(100, 0)).map((r) => r.sessionId));
		expect(found).toEqual(listed);
		markPassed("watcher-open > both created_at shapes");
	});

	test("a session with no request is not open, and an empty list reads nothing", async () => {
		expect((await openWatcherSessionIds(["w-none"])).size).toBe(0);
		expect((await openWatcherSessionIds([])).size).toBe(0);
	});
});
