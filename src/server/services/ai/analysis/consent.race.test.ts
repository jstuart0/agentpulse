/**
 * Ordered races between a consent grant, an owner change and the solo to team switch (AGEN-165, D3). The
 * grant takes the admin lock, re-reads the owner and the mode, and inserts conditionally; the switch takes the
 * same lock. Both orders are covered on both dialects. A genuinely concurrent pair at the end asserts the
 * invariant (no valid consent survives an owner change), not an order.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";
import { resetIdentityState } from "../../../test-utils/identity-reset.js";
import { seedLocalUser, setStoredMode } from "../../../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { config } = await import("../../../config.js");
const { sessions } = await import("../../../db/schema/index.js");
const consent = await import("./consent.js");
const { setMode } = await import("../../instance-mode.js");
const { NotOwnerError } = await import("../../authorization.js");

const originalDisableAuth = config.disableAuth;
beforeAll(() => initializeDatabase());

const made: string[] = [];
async function reset() {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	for (const id of made.splice(0)) await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	await resetIdentityState();
}
beforeEach(reset);
afterEach(reset);

let counter = 0;
async function seedSession(ownerUserId: string | null) {
	counter++;
	const sessionId = `consent-race-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType: "claude_code", ownerUserId });
	return sessionId;
}

const person = (userId: string, role: "admin" | "member" = "member") => ({
	userId,
	label: "user" as const,
	role,
	mode: "team" as const,
});
const solo = {
	userId: null,
	label: "anonymous" as const,
	role: "admin" as const,
	mode: "solo" as const,
};
const humanAdmin = (id: string) => ({ userId: id, label: "user" as const });

describe("grant against an owner change", () => {
	test("grant committed before an owner change is dropped by the trigger", async () => {
		const a = await seedLocalUser("race-a");
		const b = await seedLocalUser("race-b");
		await setStoredMode("team");
		const id = await seedSession(a.id);
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: a.id, actor: person(a.id) });
		await getDb().update(sessions).set({ ownerUserId: b.id }).where(eq(sessions.sessionId, id));
		expect((await consent.getConsentState(id)).consented).toBe(false);
	});

	test("owner change committed before a grant refuses the grant", async () => {
		const a = await seedLocalUser("race-a2");
		const b = await seedLocalUser("race-b2");
		await setStoredMode("team");
		const id = await seedSession(a.id);
		// The caller judged authority while A owned the session; the owner changes before the lock is taken.
		await getDb().update(sessions).set({ ownerUserId: b.id }).where(eq(sessions.sessionId, id));
		await expect(
			consent.grantConsent({ sessionId: id, expectedOwnerUserId: a.id, actor: person(a.id) }),
		).rejects.toMatchObject({ code: "owner_changed" });
		expect((await consent.getConsentState(id)).consented).toBe(false);
	});

	test("concurrent grant and owner change never leave a valid consent behind", async () => {
		const a = await seedLocalUser("race-a3");
		const b = await seedLocalUser("race-b3");
		await setStoredMode("team");
		for (let i = 0; i < 5; i++) {
			const id = await seedSession(a.id);
			await Promise.allSettled([
				consent.grantConsent({ sessionId: id, expectedOwnerUserId: a.id, actor: person(a.id) }),
				getDb().update(sessions).set({ ownerUserId: b.id }).where(eq(sessions.sessionId, id)),
			]);
			const state = await consent.getConsentState(id);
			expect(state.consented && state.valid).toBe(false);
		}
	});
});

describe("grant against the switch to team", () => {
	test("grant before the switch to team is judged by the void", async () => {
		const admin = await seedLocalUser("race-admin", "admin");
		const owner = await seedLocalUser("race-owner");
		const byOwner = await seedSession(owner.id);
		const unowned = await seedSession(null);
		await consent.grantConsent({ sessionId: byOwner, expectedOwnerUserId: owner.id, actor: solo });
		await consent.grantConsent({ sessionId: unowned, expectedOwnerUserId: null, actor: solo });
		// Granted by someone other than the owner (the anonymous solo actor): both go at the switch.
		await setMode({ mode: "team", serviceKeyDecisions: [] }, humanAdmin(admin.id));
		expect((await consent.getConsentState(byOwner)).consented).toBe(false);
		expect((await consent.getConsentState(unowned)).consented).toBe(false);
	});

	test("a grant by the owner survives the switch to team", async () => {
		const admin = await seedLocalUser("race-admin2", "admin");
		const owner = await seedLocalUser("race-owner2");
		const id = await seedSession(owner.id);
		await consent.grantConsent({
			sessionId: id,
			expectedOwnerUserId: owner.id,
			actor: { userId: owner.id, label: "user", role: "member", mode: "solo" },
		});
		await setMode({ mode: "team", serviceKeyDecisions: [] }, humanAdmin(admin.id));
		expect((await consent.getConsentState(id)).valid).toBe(true);
	});

	test("switch to team before a grant judges it under team rules", async () => {
		const admin = await seedLocalUser("race-admin3", "admin");
		const member = await seedLocalUser("race-member3");
		const unowned = await seedSession(null);
		await setMode({ mode: "team", serviceKeyDecisions: [] }, humanAdmin(admin.id));
		// The caller read solo; the lock re-reads the mode: a member can no longer grant an unowned session.
		await expect(
			consent.grantConsent({
				sessionId: unowned,
				expectedOwnerUserId: null,
				actor: { userId: member.id, label: "user", role: "member", mode: "solo" },
			}),
		).rejects.toBeInstanceOf(NotOwnerError);
		// The actor's stale mode is not trusted: the same call by an admin works.
		await consent.grantConsent({
			sessionId: unowned,
			expectedOwnerUserId: null,
			actor: { userId: admin.id, label: "user", role: "admin", mode: "solo" },
		});
		expect((await consent.getConsentState(unowned)).valid).toBe(true);
	});

	test("auth-off grant on an unowned session is void after the switch", async () => {
		const admin = await seedLocalUser("race-admin4", "admin");
		const id = await seedSession(null);
		(config as Record<string, unknown>).disableAuth = true;
		await consent.grantConsent({ sessionId: id, expectedOwnerUserId: null, actor: solo });
		(config as Record<string, unknown>).disableAuth = false;
		await setMode({ mode: "team", serviceKeyDecisions: [] }, humanAdmin(admin.id));
		expect((await consent.getConsentState(id)).consented).toBe(false);
	});
});
