/**
 * `turn_settled {sessionId}`: the web's "your turn" signal. `broadcast()` would hand it to every web-profile socket,
 * so `broadcastTurnSettled` filters per client: never a mobile socket, a restricted reader only for a session it can
 * read (solo: all), an unrestricted dashboard always. The body is the session id and nothing else.
 */
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

setDefaultTimeout(60_000);

const { initializeDatabase, getDb } = await import("../db/client.js");
const { events, sessions } = await import("../db/schema/index.js");
const { handleWsClose, handleWsOpen, broadcastTurnSettled } = await import("./handler.js");
const { notifyTurnSettled, awaitInboxBroadcastsForTest } = await import("../services/notifier.js");

beforeAll(() => initializeDatabase(), 60_000);
async function reset() {
	await getDb().delete(events);
	await getDb().delete(sessions);
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset, 60_000);
const open: Array<() => void> = [];
afterEach(async () => {
	for (const close of open.splice(0)) close();
	await reset();
}, 60_000);

async function openSocket(identity: {
	userId?: string | null;
	keyId?: string | null;
	scopes: string[];
	profile: "web" | "mobile";
}) {
	const raw: string[] = [];
	const ws = {
		data: {
			userId: identity.userId ?? null,
			keyId: identity.keyId ?? null,
			scopes: identity.scopes,
			profile: identity.profile,
		},
		send: (message: string) => raw.push(message),
		close: () => undefined,
	};
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsOpen(ws as any);
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	open.push(() => handleWsClose(ws as any));
	return { frames: () => raw.map((m) => JSON.parse(m)).filter((m) => m.type === "turn_settled") };
}

async function seedSession(sessionId: string, ownerUserId: string | null) {
	await getDb()
		.insert(sessions)
		.values({ sessionId, agentType: "claude_code", status: "active", ownerUserId });
}

describe("turn_settled reaches web readers only, never a mobile socket", () => {
	test("a mobile socket never receives it, even an unrestricted one", async () => {
		const mobile = await openSocket({ scopes: ["manage"], profile: "mobile" });
		const web = await openSocket({ scopes: ["manage"], profile: "web" });
		await seedSession("s-1", null);
		await broadcastTurnSettled("s-1");
		expect(mobile.frames()).toEqual([]);
		expect(web.frames()).toHaveLength(1);
	});

	test("a restricted team web reader who can't read the session gets nothing", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("ts-alice");
		const bob = await seedLocalUser("ts-bob");
		const bobKey = await seedKey("ts-bob-key", ["respond"], bob.id);
		await seedSession("s-alice", alice.id);
		const bobSocket = await openSocket({
			userId: bob.id,
			keyId: bobKey.id,
			scopes: ["respond"],
			profile: "web",
		});
		await broadcastTurnSettled("s-alice");
		expect(bobSocket.frames()).toEqual([]);
	});

	test("a restricted team web reader who can read the session gets it, carrying only the session id", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("ts-alice2");
		const aliceKey = await seedKey("ts-alice2-key", ["respond"], alice.id);
		await seedSession("s-alice", alice.id);
		const aliceSocket = await openSocket({
			userId: alice.id,
			keyId: aliceKey.id,
			scopes: ["respond"],
			profile: "web",
		});
		await broadcastTurnSettled("s-alice");
		expect(aliceSocket.frames()).toEqual([
			{ type: "turn_settled", data: { sessionId: "s-alice" } },
		]);
	});

	test("an unrestricted web socket gets it; a session nobody knows reaches no restricted team reader", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("ts-alice3");
		const aliceKey = await seedKey("ts-alice3-key", ["respond"], alice.id);
		const web = await openSocket({ scopes: ["manage"], profile: "web" });
		const restricted = await openSocket({
			userId: alice.id,
			keyId: aliceKey.id,
			scopes: ["respond"],
			profile: "web",
		});
		await broadcastTurnSettled("s-missing");
		expect(web.frames()).toHaveLength(1);
		expect(restricted.frames()).toEqual([]);
	});

	test("an admin's restricted socket doesn't hear a session nobody knows either", async () => {
		await setStoredMode("team");
		const admin = await seedLocalUser("ts-admin", "admin");
		const adminKey = await seedKey("ts-admin-key", ["respond"], admin.id);
		const known = await seedLocalUser("ts-owner");
		await seedSession("s-owned", known.id);
		const socket = await openSocket({
			userId: admin.id,
			keyId: adminKey.id,
			scopes: ["respond"],
			profile: "web",
		});
		await broadcastTurnSettled("s-owned");
		await broadcastTurnSettled("s-missing");
		expect(socket.frames()).toEqual([{ type: "turn_settled", data: { sessionId: "s-owned" } }]);
	});

	test("the notifier's fire-and-forget entry reaches the same sockets and can be awaited", async () => {
		const web = await openSocket({ scopes: ["manage"], profile: "web" });
		notifyTurnSettled("s-any");
		await awaitInboxBroadcastsForTest();
		expect(web.frames()).toEqual([{ type: "turn_settled", data: { sessionId: "s-any" } }]);
	});
});
