/**
 * The consent store (AGEN-165, D2/D3): grants are idempotent, the owner-change trigger drops the row, the valid
 * condition binds consent to the current owner and to the run's creation time, and withdrawal runs its hooks.
 * Real SQLite by default, Postgres under AGENTPULSE_TEST_BACKEND=postgres.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import "../../../db/__test_db.js";
import { resetIdentityState } from "../../../test-utils/identity-reset.js";
import { seedLocalUser, setStoredMode } from "../../../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { sessions } = await import("../../../db/schema/index.js");
const { executeRows } = await import("../../../db/sql-helpers.js");
const consent = await import("./consent.js");

beforeAll(() => initializeDatabase());

const made: string[] = [];
async function reset() {
	for (const id of made.splice(0)) await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	await resetIdentityState();
}
beforeEach(reset);
afterEach(reset);

let counter = 0;
async function seedSession(ownerUserId: string | null) {
	counter++;
	const sessionId = `consent-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType: "claude_code", ownerUserId });
	return sessionId;
}

const personActor = (userId: string, role: "admin" | "member" = "member") => ({
	userId,
	label: "user" as const,
	role,
	mode: "team" as const,
});
const soloActor = {
	userId: null,
	label: "anonymous" as const,
	role: "admin" as const,
	mode: "solo" as const,
};

async function validFor(sessionId: string, runCreatedAt?: string): Promise<boolean> {
	const created = runCreatedAt === undefined ? undefined : sql`${runCreatedAt}`;
	const rows = await executeRows<{ id: string }>(
		getDb(),
		sql`SELECT ${sessions.sessionId} AS id FROM ${sessions} WHERE ${sessions.sessionId} = ${sessionId} AND ${consent.validConsentCondition(sessions.sessionId, created)}`,
	);
	return rows.length === 1;
}

describe("grant", () => {
	test("grant is idempotent: a valid row keeps its granted_at", async () => {
		const owner = await seedLocalUser("c-owner");
		await setStoredMode("team");
		const id = await seedSession(owner.id);
		const first = await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: owner.id,
			actor: personActor(owner.id),
		});
		expect(first.created).toBe(true);
		await Bun.sleep(5);
		const second = await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: owner.id,
			actor: personActor(owner.id),
		});
		expect(second).toEqual({ grantedAt: first.grantedAt, created: false });
		expect((await consent.getConsentState(id)).grantedByUserId).toBe(owner.id);
	});

	test("solo: anyone signed in grants an unowned session", async () => {
		const id = await seedSession(null);
		const result = await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: null,
			actor: soloActor,
		});
		expect(result.created).toBe(true);
		expect(await validFor(id)).toBe(true);
	});

	test("an unknown session is session_not_found", async () => {
		await expect(
			consent.grantConsent({ sessionId: "nope", expectedOwnerUserId: null, actor: soloActor }),
		).rejects.toMatchObject({ code: "session_not_found" });
	});
});

describe("owner change", () => {
	test("changing the owner deletes the consent; null to user and back leaves none", async () => {
		const a = await seedLocalUser("c-a");
		const b = await seedLocalUser("c-b");
		const id = await seedSession(null);
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: null, actor: soloActor });
		await getDb().update(sessions).set({ ownerUserId: a.id }).where(eq(sessions.sessionId, id));
		expect((await consent.getConsentState(id)).consented).toBe(false);
		await getDb().update(sessions).set({ ownerUserId: null }).where(eq(sessions.sessionId, id));
		expect((await consent.getConsentState(id)).consented).toBe(false);
		// A to B to A
		await getDb().update(sessions).set({ ownerUserId: a.id }).where(eq(sessions.sessionId, id));
		await setStoredMode("team");
		await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: a.id,
			actor: personActor(a.id),
		});
		await getDb().update(sessions).set({ ownerUserId: b.id }).where(eq(sessions.sessionId, id));
		await getDb().update(sessions).set({ ownerUserId: a.id }).where(eq(sessions.sessionId, id));
		expect((await consent.getConsentState(id)).consented).toBe(false);
	});

	test("an update that leaves the owner alone keeps the consent", async () => {
		const id = await seedSession(null);
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: null, actor: soloActor });
		await getDb()
			.update(sessions)
			.set({ displayName: "renamed" })
			.where(eq(sessions.sessionId, id));
		await getDb().update(sessions).set({ ownerUserId: null }).where(eq(sessions.sessionId, id));
		expect((await consent.getConsentState(id)).valid).toBe(true);
	});
});

describe("the valid condition", () => {
	test("needs the row, and for a run a granted_at no later than the run's created_at", async () => {
		const id = await seedSession(null);
		expect(await validFor(id)).toBe(false);
		const { grantedAt } = await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: null,
			actor: soloActor,
		});
		expect(await validFor(id)).toBe(true);
		expect(await validFor(id, grantedAt)).toBe(true); // equal stays visible
		expect(await validFor(id, new Date(Date.parse(grantedAt) - 1).toISOString())).toBe(false);
		expect(await validFor(id, new Date(Date.parse(grantedAt) + 1).toISOString())).toBe(true);
	});
});

describe("states, listing and withdrawal", () => {
	test("getConsentStates takes at most 200 ids and answers in one map", async () => {
		const id = await seedSession(null);
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: null, actor: soloActor });
		const states = await consent.getConsentStates([id, "absent"]);
		expect(states.get(id)?.valid).toBe(true);
		expect(states.has("absent")).toBe(false);
		await expect(
			consent.getConsentStates(Array.from({ length: 201 }, (_, i) => `x${i}`)),
		).rejects.toThrow(RangeError);
	});

	test("withdrawal deletes the row, runs hooks in the same call and is idempotent", async () => {
		const id = await seedSession(null);
		const seen: string[] = [];
		consent.registerConsentWithdrawalHook(async (_tx, sessionId) => {
			seen.push(sessionId);
		});
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: null, actor: soloActor });
		expect(await consent.withdrawConsent(id)).toEqual({ removed: true });
		expect(await consent.withdrawConsent(id)).toEqual({ removed: false });
		expect(seen.filter((s) => s === id)).toHaveLength(2);
		expect((await consent.getConsentState(id)).consented).toBe(false);
	});

	test("team: a member lists their own and unowned consented sessions, not another member's", async () => {
		const a = await seedLocalUser("c-la");
		const b = await seedLocalUser("c-lb");
		await setStoredMode("team");
		const mine = await seedSession(a.id);
		const theirs = await seedSession(b.id);
		await consent.grantConsent({
			sessionId: mine,
			expectedOwnerUserId: a.id,
			actor: personActor(a.id),
		});
		await consent.grantConsent({
			sessionId: theirs,
			expectedOwnerUserId: b.id,
			actor: personActor(b.id),
		});
		const listed = (await consent.listConsentedSessions(personActor(a.id), 50)).map(
			(s) => s.sessionId,
		);
		expect(listed).toContain(mine);
		expect(listed).not.toContain(theirs);
		const admin = await seedLocalUser("c-ladmin", "admin");
		const all = (await consent.listConsentedSessions(personActor(admin.id, "admin"), 50)).map(
			(s) => s.sessionId,
		);
		expect(all).toEqual(expect.arrayContaining([mine, theirs]));
	});
});
