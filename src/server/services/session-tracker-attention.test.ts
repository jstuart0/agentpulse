/**
 * The Blocked / Your turn / Unknown split over the candidate scan (S12): `stats.attention` and
 * `GET /sessions?attention=blocked` are one reading, taken per viewer, and the watcher-held set that
 * feeds Blocked is bounded on its own so it can neither be displaced by nor displace the scan.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./ai/__test_db.js";
import type { Actor } from "../auth/actor.js";
import { markPassed } from "../test-utils/pass-log.js";

const { getDb, initializeDatabase } = await import("../db/client.js");
const { aiHitlRequests, sessions } = await import("../db/schema/index.js");
const {
	getSessions,
	getSessionCards,
	getStats,
	_setOperationalCandidateCapForTest,
	_setWatcherHeldCapForTest,
} = await import("./session-tracker.js");
const { openHitlRequest } = await import("./ai/hitl-service.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");

const ALICE: Actor = { userId: "u-alice", label: "user", role: "member", mode: "team" };
const ADMIN: Actor = { userId: "u-admin", label: "user", role: "admin", mode: "team" };
const NO_ROLE: Actor = { userId: null, label: "supervisor", role: "none", mode: "team" };

beforeAll(() => initializeDatabase());
async function reset() {
	_setOperationalCandidateCapForTest(null);
	_setWatcherHeldCapForTest(null);
	await getDb().delete(aiHitlRequests).execute();
	await getDb().delete(sessions).execute();
}
beforeEach(reset);
afterEach(reset);

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const PERMISSION = { permissionWait: { ids: ["t1"], anon: 0, prevStatus: null } };

let sequence = 0;
async function seed(sessionId: string, overrides: Record<string, unknown> = {}, watcher = false) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			displayName: sessionId,
			agentType: "claude_code",
			status: "active",
			metadata: {},
			ownerUserId: ALICE.userId,
			lastActivityAt: ago(1_000 * ++sequence),
			...overrides,
		} as never)
		.execute();
	if (watcher) await openHitlRequest({ proposalId: `p-${sessionId}`, sessionId });
}

const TURN = { lastAgentTurnCompletedAt: ago(60 * 60_000) };
const ACKED = { ...TURN, lastUserAcknowledgedAt: ago(30 * 60_000) };

/** Eight sessions, one of each kind the plan names. */
async function seedEight() {
	await seed("permission", { metadata: PERMISSION, semanticStatus: "waiting", isWorking: true });
	await seed("agent", { semanticStatus: "waiting" });
	await seed("turn", TURN);
	await seed("watcher-on-acked-turn", ACKED, true);
	await seed("watcher-on-working", { isWorking: true }, true);
	await seed("failed-with-wait", { status: "failed", endedAt: ago(60_000), metadata: PERMISSION });
	await seed("idle");
	await seed("others-watcher", { ...ACKED, ownerUserId: "u-bob" }, true);
}

const blockedIds = async (viewer: Actor, extra = {}) =>
	(await getSessions({ attention: "blocked", viewer, ...extra })).sessions
		.map((s) => s.sessionId)
		.sort();

describe("session-tracker attention", () => {
	test("attention.blocked equals the attention=blocked total equals a hand count over 8 sessions", async () => {
		await seedEight();
		const alice = await getStats({ viewer: ALICE });
		const list = await getSessions({ attention: "blocked", viewer: ALICE });
		// permission wait + a watcher on an acked turn; the agent wait and the plain turn are Your turn.
		expect(alice.attention).toEqual({ blocked: 2, yourTurn: 2, unknown: 0, truncated: false });
		expect(list.total).toBe(2);
		expect(await blockedIds(ALICE)).toEqual(["permission", "watcher-on-acked-turn"]);
		expect(list.truncated).toBe(false);

		// An admin may read the other member's session too: its watcher makes it Blocked.
		const admin = await getStats({ viewer: ADMIN });
		expect(admin.attention.blocked).toBe(3);
		expect(await blockedIds(ADMIN)).toEqual([
			"others-watcher",
			"permission",
			"watcher-on-acked-turn",
		]);
	});

	test("another member's turn and agent waits are Unknown to the viewer, and their watcher reveals nothing", async () => {
		await seed("b-turn", { ...TURN, ownerUserId: "u-bob" }, true);
		await seed("b-agent", { semanticStatus: "waiting", ownerUserId: "u-bob" });
		await seed("b-permission", { metadata: PERMISSION, ownerUserId: "u-bob" });
		const stats = await getStats({ viewer: ALICE });
		expect(stats.attention).toEqual({ blocked: 1, yourTurn: 0, unknown: 2, truncated: false });
		expect(await blockedIds(ALICE)).toEqual(["b-permission"]);
		expect((await getStats({ viewer: NO_ROLE })).attention.unknown).toBe(2);
		expect(await blockedIds(NO_ROLE)).toEqual(["b-permission"]);
		// With no viewer nothing about a watcher is served at all.
		const anonymous = await getStats();
		expect(anonymous.attention).toEqual({ blocked: 1, yourTurn: 0, unknown: 2, truncated: false });
	});

	test("a watcher-held session is Blocked only when it is idle: working, failed and completed keep their state", async () => {
		await seed("held-working", { isWorking: true }, true);
		await seed("held-failed", { status: "failed", endedAt: ago(60_000) }, true);
		await seed("held-completed", { status: "completed", endedAt: ago(60_000) }, true);
		await seed("held-idle", {}, true);
		const stats = await getStats({ viewer: ALICE });
		expect(await blockedIds(ALICE)).toEqual(["held-idle"]);
		expect(stats.attention.blocked).toBe(1);
		expect(stats.operational).toMatchObject({ working: 1, error: 1, idle: 1 });
		const cards = await getSessionCards({ attention: "blocked", viewer: ALICE });
		expect(cards.sessions.map((s) => s.sessionId)).toEqual(["held-idle"]);
	});

	test("host scope narrows the held set and the scan the same way", async () => {
		await seed("on-h1", { reportedHost: "h1", ...ACKED }, true);
		await seed("on-h2", { reportedHost: "h2", ...ACKED }, true);
		const scoped = { host: { kind: "host", host: "h1" } } as never;
		expect(await blockedIds(ALICE, scoped)).toEqual(["on-h1"]);
		expect((await getStats({ viewer: ALICE, ...(scoped as object) })).attention.blocked).toBe(1);
		expect(await blockedIds(ALICE)).toEqual(["on-h1", "on-h2"]);
	});

	test("the cap does not displace waiting rows", async () => {
		_setOperationalCandidateCapForTest(3);
		await seed("w-permission", { metadata: PERMISSION });
		await seed("w-agent", { semanticStatus: "waiting" });
		await seed("w-turn", TURN);
		await seed("held-a", ACKED, true);
		await seed("held-b", ACKED, true);
		const stats = await getStats({ viewer: ALICE });
		expect(stats.truncated).toBe(true);
		// All three waiting rows still classify; the two held rows are counted from their own set.
		expect(stats.operational.waiting).toBe(3);
		expect(stats.attention).toEqual({ blocked: 3, yourTurn: 2, unknown: 0, truncated: true });
		expect(await blockedIds(ALICE)).toEqual(["held-a", "held-b", "w-permission"]);

		// The held set has a bound of its own, and says so when it is hit.
		_setOperationalCandidateCapForTest(null);
		_setWatcherHeldCapForTest(1);
		const bounded = await getStats({ viewer: ALICE });
		expect(bounded.attention.truncated).toBe(true);
		// Both held rows are in the scan, so the check on the scanned rows finds the one the cap cut.
		expect(bounded.attention.blocked).toBe(3);
		expect((await getSessions({ attention: "blocked", viewer: ALICE })).truncated).toBe(true);
		markPassed("session-tracker attention > the cap does not displace waiting rows");
	});

	test("a held working session the cap left out of the scan is still not Blocked", async () => {
		_setOperationalCandidateCapForTest(2);
		await seed("cap-permission", { metadata: PERMISSION });
		await seed("cap-failed", { status: "failed", endedAt: ago(60_000) });
		await seed("cap-held-working", { isWorking: true }, true);
		await seed("cap-held-idle", ACKED, true);
		const stats = await getStats({ viewer: ALICE });
		expect(stats.truncated).toBe(true);
		expect(await blockedIds(ALICE)).toEqual(["cap-held-idle", "cap-permission"]);
		expect(stats.attention.blocked).toBe(2);
	});

	test("an open request outside the held cap on a scanned waiting row is Blocked, never Your turn", async () => {
		await seed("ov-a", TURN, true);
		await seed("ov-b", TURN, true);
		await seed("ov-c", TURN, true);
		await seed("ov-plain", TURN);
		_setWatcherHeldCapForTest(1);
		const stats = await getStats({ viewer: ALICE });
		expect(stats.attention).toEqual({ blocked: 3, yourTurn: 1, unknown: 0, truncated: true });
		expect(await blockedIds(ALICE)).toEqual(["ov-a", "ov-b", "ov-c"]);
	});

	test("the membership check runs in chunks: 620 scanned waiting rows with open requests are all Blocked", async () => {
		const total = 620; // past the 500-id chunk, so a second chunk runs
		const rows = Array.from({ length: total }, (_, i) => ({
			sessionId: `ch-${i}`,
			displayName: `ch-${i}`,
			agentType: "claude_code",
			status: "active",
			metadata: {},
			ownerUserId: ALICE.userId,
			lastActivityAt: ago(1_000 * (i + 1)),
			...TURN,
		}));
		for (let from = 0; from < total; from += 200) {
			await getDb()
				.insert(sessions)
				.values(rows.slice(from, from + 200) as never)
				.execute();
		}
		await getDb()
			.insert(aiHitlRequests)
			.values(
				rows.map((r, i) => ({
					proposalId: `ch-p-${i}`,
					sessionId: r.sessionId,
					status: "awaiting_reply",
					expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
				})),
			)
			.execute();
		_setWatcherHeldCapForTest(1);
		const stats = await getStats({ viewer: ALICE });
		expect(stats.attention).toMatchObject({ blocked: total, yourTurn: 0, truncated: true });
	});

	test("one list page and one stats call each cost one statement more with a viewer", async () => {
		await seedEight();
		const page = async (viewer?: Actor) =>
			countDbCalls(async () => {
				await getSessions({ limit: 20, ...(viewer ? { viewer } : {}) });
			});
		const stats = async (viewer?: Actor) =>
			countDbCalls(async () => {
				await getStats(viewer ? { viewer } : undefined);
			});
		expect(await page(ALICE)).toBe((await page()) + 1);
		expect(await stats()).toBe(2);
		expect(await stats(ALICE)).toBe(3);
	});
});
