/**
 * The owner-change trigger covers every owner writer (AGEN-165, D3). The table of files below must equal the keys
 * of `OWNER_WRITERS_ALLOWED` (the population `check:ownership-guards` enforces): a writer added to that list fails
 * here until it gets a case. A file that updates an existing row's owner has a case showing a consent present
 * before the write is gone after it; a file that only creates rows has a case showing its write is an insert (so
 * no consent can exist for a new session id yet).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { OWNER_WRITERS_ALLOWED } from "../../../../../scripts/lib/ownership-guards.js";
import "../../../db/__test_db.js";
import { resetIdentityState } from "../../../test-utils/identity-reset.js";
import { seedKey, seedLocalUser } from "../../../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { sessions } = await import("../../../db/schema/index.js");
const consent = await import("./consent.js");
const ownerAdmin = await import("../../session-owner-admin.js");
const serviceKeys = await import("../../service-keys.js");

const ROOT = join(import.meta.dir, "../../../../..");
beforeAll(() => initializeDatabase());

const made: string[] = [];
async function reset() {
	for (const id of made.splice(0)) await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	await resetIdentityState();
}
beforeEach(reset);
afterEach(reset);

let counter = 0;
async function consentedSession(init: {
	ownerUserId?: string | null;
	ingestKeyId?: string | null;
}) {
	counter++;
	const sessionId = `owner-trigger-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	made.push(sessionId);
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			agentType: "claude_code",
			ownerUserId: init.ownerUserId ?? null,
			ingestKeyId: init.ingestKeyId ?? null,
		});
	await consent.grantConsent({
		sessionId,
		expectedOwnerUserId: init.ownerUserId ?? null,
		actor: { userId: null, label: "anonymous", role: "admin", mode: "solo" },
	});
	expect((await consent.getConsentState(sessionId)).consented).toBe(true);
	return sessionId;
}

const consentedAfter = async (sessionId: string) =>
	(await consent.getConsentState(sessionId)).consented;
const source = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** A writer that creates rows and never updates an owner: the write is an insert of the session. */
function createsRowsOnly(rel: string) {
	const text = source(rel);
	expect(text).toMatch(/\.insert\(sessions\)/);
	expect(text).not.toMatch(/\.set\(\s*\{[^}]*ownerUserId/s);
}

/** A writer whose owner write is guarded to an empty owner; the guard text must still be there. */
function guardedFill(rel: string, guard: RegExp) {
	expect(source(rel)).toMatch(guard);
}

const CASES: Record<string, () => Promise<void>> = {
	"src/server/services/session-owner-admin.ts": async () => {
		const owner = await seedLocalUser("ot-a");
		const other = await seedLocalUser("ot-b");
		const changed = await consentedSession({ ownerUserId: owner.id });
		await ownerAdmin.changeSessionOwner(changed, other.id);
		expect(await consentedAfter(changed)).toBe(false);
		const claimed = await consentedSession({});
		await ownerAdmin.claimUnassignedSessions(other.id);
		expect(await consentedAfter(claimed)).toBe(false);
	},
	"src/server/services/service-keys.ts": async () => {
		const user = await seedLocalUser("ot-key-owner");
		const key = await seedKey("ot-key", ["manage"], null);
		const id = await consentedSession({ ingestKeyId: key.id });
		await serviceKeys.applyApiKeyPatch(
			key.id,
			{ ownerUserId: user.id, attributeSessions: true },
			true,
		);
		const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, id));
		expect(row?.ownerUserId).toBe(user.id);
		expect(await consentedAfter(id)).toBe(false);
	},
	"src/server/services/launch-dispatch.ts": async () => {
		// associateObservedSession's guarded fill, as the statement it issues.
		guardedFill(
			"src/server/services/launch-dispatch.ts",
			/\.set\(\{ ownerUserId: resolution\.launchRequest\.requestedByUserId \}\)\s*\.where\(and\(eq\(sessions\.sessionId, input\.sessionId\), isNull\(sessions\.ownerUserId\)\)\)/,
		);
		const user = await seedLocalUser("ot-launch");
		const id = await consentedSession({});
		await getDb()
			.update(sessions)
			.set({ ownerUserId: user.id })
			.where(and(eq(sessions.sessionId, id), isNull(sessions.ownerUserId)));
		expect(await consentedAfter(id)).toBe(false);
	},
	"src/server/services/event-processor.ts": async () => {
		// The creation-race first fill, as the statement it issues (both owner columns still null).
		guardedFill(
			"src/server/services/event-processor.ts",
			/sql`\$\{sessions\.ownerUserId\} IS NULL AND \$\{sessions\.ingestKeyId\} IS NULL`/,
		);
		const user = await seedLocalUser("ot-ingest");
		const id = await consentedSession({});
		await getDb()
			.update(sessions)
			.set({ ownerUserId: user.id })
			.where(
				and(eq(sessions.sessionId, id), isNull(sessions.ownerUserId), isNull(sessions.ingestKeyId)),
			);
		expect(await consentedAfter(id)).toBe(false);
	},
	"src/server/services/managed-session-state.ts": async () => {
		const text = source("src/server/services/managed-session-state.ts");
		expect(text).toMatch(/\.insert\(sessions\)/);
		expect(text).toMatch(/ownerUserId: owner\.ownerUserId/);
	},
	"src/server/services/claude-takeover-settle.ts": async () => {
		createsRowsOnly("src/server/services/claude-takeover-settle.ts");
	},
};

describe("the owner-change trigger covers every owner writer", () => {
	test("the table of writers equals OWNER_WRITERS_ALLOWED, six files, session-owner-admin among them", () => {
		const allowed = Object.keys(OWNER_WRITERS_ALLOWED).sort();
		expect(allowed).toHaveLength(6);
		expect(allowed).toContain("src/server/services/session-owner-admin.ts");
		expect(Object.keys(CASES).sort()).toEqual(allowed);
	});

	for (const [file, run] of Object.entries(CASES)) {
		test(
			`${file}: a consent present before its write is gone after it, or the write creates rows only`,
			run,
		);
	}
});
