/**
 * What the session detail costs the database. The page is opened on every
 * click into a session, so its statement count is pinned per caller. The
 * reporting key's name and owner and the instance mode ride on the session
 * read; the two service-key lists are read together, in one statement, and
 * only for a key that has no owner (the one case that needs them). An
 * observe-scoped key never sees the field and costs nothing for it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
	setServiceKeyList,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions } = await import("../db/schema/index.js");
const { config } = await import("../config.js");
const { app } = await import("../app.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");

beforeAll(async () => {
	await initializeDatabase();
});

async function reset() {
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessions);
}
beforeEach(reset);
afterEach(reset);

type Mode = "solo" | "team";
type Caller = "cookie member" | "cookie admin" | "manage key" | "observe key";
type KeyState = "no key" | "owned key" | "service key";

async function seedSession(sessionId: string, ingestKeyId: string | null) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			displayName: sessionId,
			agentType: "claude_code",
			status: "active",
			metadata: {},
			ingestKeyId,
		} as never);
}

async function headersFor(caller: Caller): Promise<Headers> {
	const stranger = await seedLocalUser("cost-stranger");
	if (caller === "cookie member") return cookieHeadersFor(stranger.id);
	if (caller === "cookie admin") {
		return cookieHeadersFor((await seedLocalUser("cost-admin", "admin")).id);
	}
	const scope = caller === "manage key" ? "manage" : "observe";
	return bearerHeaders((await seedKey("cost-caller", [scope], stranger.id)).key);
}

async function reportingKeyFor(state: KeyState): Promise<string | null> {
	if (state === "no key") return null;
	if (state === "owned key") {
		return (await seedKey("cost-reporter", ["ingest"], (await seedLocalUser("cost-keyowner")).id))
			.id;
	}
	const service = await seedKey("cost-service", ["ingest"], null);
	await setServiceKeyList([service.id]);
	return service.id;
}

/** Statements one GET /sessions/:id issues for this caller, mode and recorded key. */
async function statementsFor(mode: Mode, caller: Caller, state: KeyState): Promise<number> {
	await setStoredMode(mode);
	const headers = await headersFor(caller);
	await seedSession("cost-session", await reportingKeyFor(state));
	let status = 0;
	const statements = await countDbCalls(async () => {
		const res = await app.request("/api/v1/sessions/cost-session", { headers });
		status = res.status;
		await res.json();
	});
	expect(status).toBe(200);
	return statements;
}

const MODES: Mode[] = ["solo", "team"];
const CALLERS: Caller[] = ["cookie member", "cookie admin", "manage key", "observe key"];
const STATES: KeyState[] = ["no key", "owned key", "service key"];

async function table(): Promise<Record<string, number>> {
	const cells: Record<string, number> = {};
	for (const mode of MODES) {
		for (const caller of CALLERS) {
			for (const state of STATES) {
				await reset();
				cells[`${mode} / ${caller} / ${state}`] = await statementsFor(mode, caller, state);
			}
		}
	}
	return cells;
}

describe("statements per GET /sessions/:id", () => {
	test("the count per caller, mode and recorded key", async () => {
		expect(await table()).toEqual(EXPECTED);
	});

	test("auth disabled on a solo instance: a key-less session and an owned-key one cost the same", async () => {
		const original = config.disableAuth;
		(config as Record<string, unknown>).disableAuth = true;
		try {
			await seedSession("cost-off-base", null);
			await seedSession("cost-off-owned", await reportingKeyFor("owned key"));
			const base = await getCounted("cost-off-base");
			const owned = await getCounted("cost-off-owned");
			expect({ base, owned }).toEqual({ base: DISABLED_AUTH_COST, owned: DISABLED_AUTH_COST });
		} finally {
			(config as Record<string, unknown>).disableAuth = original;
		}
	});
});

describe("hostControl on the detail", () => {
	test("a managed session costs one more statement than an unmanaged one, and carries hostControl", async () => {
		const { managedSessions, launchRequests, supervisors } = await import("../db/schema/index.js");
		const { seedManagedSession, seedSupervisor } = await import(
			"../test-utils/supervisor-fixture.js"
		);
		await reset();
		await setStoredMode("solo");
		const headers = await headersFor("manage key");
		await seedSession("cost-plain", null);
		await seedSupervisor("cost-host", { leaseOffsetMs: -60_000, leaseBaseMs: Date.now() });
		await seedManagedSession({
			sessionId: "cost-managed",
			supervisorId: "cost-host",
			managedState: "managed",
		});
		const read = async (sessionId: string) => {
			let body: { session: { hostControl?: { state: string; lastSeenAt: string | null } } } = {
				session: {},
			};
			const statements = await countDbCalls(async () => {
				const res = await app.request(`/api/v1/sessions/${sessionId}`, { headers });
				expect(res.status).toBe(200);
				body = (await res.json()) as typeof body;
			});
			return { statements, hostControl: body.session.hostControl };
		};
		try {
			const plain = await read("cost-plain");
			const managed = await read("cost-managed");
			expect(plain.hostControl).toBeUndefined();
			expect(managed.hostControl?.state).toBe("offline");
			expect(typeof managed.hostControl?.lastSeenAt).toBe("string");
			// The managed-session lookup the DTO already makes is in both; the host read is the one extra.
			expect(managed.statements).toBe(plain.statements + 1);
		} finally {
			await getDb().delete(managedSessions);
			await getDb().delete(launchRequests);
			await getDb().delete(supervisors);
		}
	});
});

async function getCounted(sessionId: string): Promise<number> {
	return countDbCalls(async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`);
		expect(res.status).toBe(200);
		await res.json();
	});
}

const DISABLED_AUTH_COST = 7;
/** Origin of each number: cookie 7, manage key 6, observe key 5 before the reporting key existed; a service key adds the one list read. Every caller with manage scope then pays one more read: the owner check that decides whether the control-actions embed is theirs (S5 round 3). Observe callers get no embed and pay nothing. */
const EXPECTED: Record<string, number> = {
	"solo / cookie member / no key": 10,
	"solo / cookie member / owned key": 10,
	"solo / cookie member / service key": 11,
	"solo / cookie admin / no key": 10,
	"solo / cookie admin / owned key": 10,
	"solo / cookie admin / service key": 11,
	"solo / manage key / no key": 9,
	"solo / manage key / owned key": 9,
	"solo / manage key / service key": 10,
	"solo / observe key / no key": 8,
	"solo / observe key / owned key": 8,
	"solo / observe key / service key": 8,
	"team / cookie member / no key": 11,
	"team / cookie member / owned key": 11,
	"team / cookie member / service key": 12,
	"team / cookie admin / no key": 11,
	"team / cookie admin / owned key": 11,
	"team / cookie admin / service key": 12,
	"team / manage key / no key": 10,
	"team / manage key / owned key": 10,
	"team / manage key / service key": 11,
	"team / observe key / no key": 8,
	"team / observe key / owned key": 8,
	"team / observe key / service key": 8,
};
