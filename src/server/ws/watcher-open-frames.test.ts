/**
 * `watcherOpen` on session frames (S12): stamped once, as the frame goes out, and then kept only for the
 * sockets that may read the session. A lookup that fails or runs out of time sends the frame without the
 * field (the app reads that as "unknown"), never with `false`.
 */
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { EventEmitter } from "node:events";
import "../db/__test_db.js";
import type { Session, SessionEvent } from "../../shared/types.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

setDefaultTimeout(60_000);

const { initializeDatabase, getDb } = await import("../db/client.js");
const { aiHitlRequests, sessions } = await import("../db/schema/index.js");
const { stampMachine } = await import("../services/effective-machine.js");
const { mapSessionDto } = await import("../services/session-dto.js");
const { openHitlRequest } = await import("../services/ai/hitl-service.js");
const { stampWatcherOpen } = await import("../services/watcher-open.js");
const { composeAnnotations, handleWsClose, handleWsOpen, handleWsMessage, initWsBroadcaster } =
	await import("./handler.js");

type BusEvents = {
	session_created: [Session];
	session_updated: [Session];
	session_event: [{ sessionId: string; event: SessionEvent }];
};
class TestBus extends EventEmitter<BusEvents> {}

beforeAll(() => initializeDatabase(), 60_000);

async function reset() {
	await getDb().delete(aiHitlRequests);
	await getDb().delete(sessions);
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset, 60_000);
const closers: Array<() => void> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) close();
	await reset();
}, 60_000);

interface Socket {
	frames: Array<{ type: string; data: { session: Record<string, unknown> } }>;
}

async function openSocket(identity: {
	userId?: string | null;
	keyId?: string | null;
	scopes: string[];
}): Promise<Socket> {
	const frames: Socket["frames"] = [];
	const ws = {
		data: {
			userId: identity.userId ?? null,
			keyId: identity.keyId ?? null,
			scopes: identity.scopes,
			profile:
				identity.scopes.includes("manage") || identity.scopes.includes("*") ? "web" : "mobile",
		},
		send: (message: string) => frames.push(JSON.parse(message)),
		close: () => undefined,
	};
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsOpen(ws as any);
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsMessage(ws as any, JSON.stringify({ type: "subscribe", channels: ["sessions"] }));
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	closers.push(() => handleWsClose(ws as any));
	return { frames };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

async function seedSession(sessionId: string, ownerUserId: string | null) {
	await getDb()
		.insert(sessions)
		.values({ sessionId, agentType: "claude_code", status: "active", ownerUserId });
}

async function frameFor(bus: TestBus, sessionId: string): Promise<void> {
	const [row] = await getDb().select().from(sessions);
	bus.emit("session_updated", mapSessionDto({ ...row, sessionId }) as unknown as Session);
	await settle();
}

function broadcaster(options: Parameters<typeof initWsBroadcaster>[1] = {}) {
	const bus = new TestBus();
	initWsBroadcaster(bus, {
		annotate: composeAnnotations(stampMachine, stampWatcherOpen),
		annotateTimeoutMs: 1000,
		...options,
	});
	return bus;
}

describe("watcher-open frames", () => {
	test("an ordinary frame carries watcherOpen: true while a request is open, and false after it closes", async () => {
		await seedSession("f1", null);
		const socket = await openSocket({ scopes: ["*"] });
		const bus = broadcaster();
		await openHitlRequest({ proposalId: "p1", sessionId: "f1" });
		socket.frames.length = 0;
		await frameFor(bus, "f1");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(true);

		await getDb().update(aiHitlRequests).set({ status: "declined" });
		await frameFor(bus, "f1");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(false);
	});

	test("a lookup that throws or times out sends the frame without watcherOpen, never false", async () => {
		await seedSession("f2", null);
		const socket = await openSocket({ scopes: ["*"] });
		const select = spyOn(getDb(), "select").mockImplementation(() => {
			throw new Error("db down");
		});
		const failing = stampWatcherOpen({ sessionId: "f2" } as Session);
		await expect(failing).rejects.toThrow("db down");
		select.mockRestore();

		const throwing = broadcaster({
			annotate: composeAnnotations(async () => {
				throw new Error("boom");
			}),
		});
		await frameFor(throwing, "f2");
		const slow = broadcaster({
			annotate: () => new Promise<Session>(() => undefined),
			annotateTimeoutMs: 20,
		});
		await frameFor(slow, "f2");
		expect(socket.frames.length).toBeGreaterThanOrEqual(2);
		for (const frame of socket.frames) expect("watcherOpen" in frame.data.session).toBe(false);
	});

	test("another member's socket gets no watcherOpen; the owner and an admin do", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("wo-alice");
		const bob = await seedLocalUser("wo-bob");
		const admin = await seedLocalUser("wo-admin", "admin");
		const aliceKey = await seedKey("wo-alice-key", ["respond"], alice.id);
		const bobKey = await seedKey("wo-bob-key", ["respond"], bob.id);
		await seedSession("f3", alice.id);
		await openHitlRequest({ proposalId: "p3", sessionId: "f3" });
		const sockets = {
			alice: await openSocket({ userId: alice.id, keyId: aliceKey.id, scopes: ["respond"] }),
			bob: await openSocket({ userId: bob.id, keyId: bobKey.id, scopes: ["respond"] }),
			admin: await openSocket({ userId: admin.id, scopes: ["*"] }),
		};
		const bus = broadcaster();
		await frameFor(bus, "f3");
		expect(sockets.alice.frames.at(-1)?.data.session.watcherOpen).toBe(true);
		expect(sockets.admin.frames.at(-1)?.data.session.watcherOpen).toBe(true);
		// Bob can read the frame (team members are told sessions exist only when they may read them): none arrives, or arrives bare.
		for (const frame of sockets.bob.frames) expect("watcherOpen" in frame.data.session).toBe(false);
	});

	test("a manage-scope key and a dashboard user who aren't the owner get no watcherOpen; the owner's socket does (D28)", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("wm-alice");
		const bob = await seedLocalUser("wm-bob");
		const carol = await seedLocalUser("wm-carol");
		const aliceManage = await seedKey("wm-alice-manage", ["manage"], alice.id);
		const bobManage = await seedKey("wm-bob-manage", ["manage"], bob.id);
		await seedSession("f4", alice.id);
		await openHitlRequest({ proposalId: "p4", sessionId: "f4" });
		const sockets = {
			ownerKey: await openSocket({ userId: alice.id, keyId: aliceManage.id, scopes: ["manage"] }),
			otherKey: await openSocket({ userId: bob.id, keyId: bobManage.id, scopes: ["manage"] }),
			otherDashboard: await openSocket({ userId: carol.id, scopes: ["*"] }),
			ownerDashboard: await openSocket({ userId: alice.id, scopes: ["*"] }),
		};
		const bus = broadcaster();
		await frameFor(bus, "f4");
		const seen = (name: keyof typeof sockets) => sockets[name].frames.at(-1)?.data.session;
		expect(seen("ownerKey")?.watcherOpen).toBe(true);
		expect(seen("ownerDashboard")?.watcherOpen).toBe(true);
		// The frame itself still reaches them (the dashboard feed is unfiltered), without the field.
		expect(seen("otherKey")).toBeDefined();
		expect("watcherOpen" in (seen("otherKey") ?? {})).toBe(false);
		expect(seen("otherDashboard")).toBeDefined();
		expect("watcherOpen" in (seen("otherDashboard") ?? {})).toBe(false);
	});

	test("a frame for a deleted session goes out as it does today, without watcherOpen", async () => {
		await seedSession("f5", null);
		const socket = await openSocket({ scopes: ["*"] });
		const bus = broadcaster();
		const [row] = await getDb().select().from(sessions);
		await getDb().delete(sessions);
		bus.emit("session_updated", mapSessionDto(row as never) as unknown as Session);
		await settle();
		expect(socket.frames).toHaveLength(1);
		expect("watcherOpen" in (socket.frames[0]?.data.session ?? {})).toBe(false);
	});
});
