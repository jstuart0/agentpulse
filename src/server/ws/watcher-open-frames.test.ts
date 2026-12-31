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
const {
	composeAnnotations,
	handleWsClose,
	handleWsOpen,
	handleWsMessage,
	heartbeatTick,
	initWsBroadcaster,
	WS_CLOSE_AUTHORITY_CHANGED,
} = await import("./handler.js");
const apiKeyModule = await import("../auth/api-key.js");
const { apiKeys, users } = await import("../db/schema/index.js");
const { eq } = await import("drizzle-orm");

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
	closes: Array<{ code: number; reason: string }>;
}

async function openSocket(identity: {
	userId?: string | null;
	keyId?: string | null;
	scopes: string[];
}): Promise<Socket> {
	const frames: Socket["frames"] = [];
	const closes: Socket["closes"] = [];
	const ws = {
		data: {
			userId: identity.userId ?? null,
			keyId: identity.keyId ?? null,
			scopes: identity.scopes,
			profile:
				identity.scopes.includes("manage") || identity.scopes.includes("*") ? "web" : "mobile",
		},
		send: (message: string) => frames.push(JSON.parse(message)),
		close: (code: number, reason: string) => closes.push({ code, reason }),
	};
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsOpen(ws as any);
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsMessage(ws as any, JSON.stringify({ type: "subscribe", channels: ["sessions"] }));
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	closers.push(() => handleWsClose(ws as any));
	return {
		frames,
		closes,
	};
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

describe("an unrestricted socket's watcher reader follows the key's live owner", () => {
	test("a manage key handed to an admin closes its socket instead of reading as the admin", async () => {
		await setStoredMode("team");
		const alice = await seedLocalUser("tr-alice");
		const admin = await seedLocalUser("tr-admin", "admin");
		const key = await seedKey("tr-manage", ["manage"], alice.id);
		await seedSession("t1", alice.id);
		const socket = await openSocket({ userId: alice.id, keyId: key.id, scopes: ["manage"] });
		await getDb().update(apiKeys).set({ ownerUserId: admin.id }).where(eq(apiKeys.id, key.id));
		await heartbeatTick();
		expect(socket.closes).toEqual([
			{ code: WS_CLOSE_AUTHORITY_CHANGED, reason: "api_key_owner_changed" },
		]);
	});

	test("an owner demoted from admin stops being told about other members' requests", async () => {
		await setStoredMode("team");
		const boss = await seedLocalUser("dm-boss", "admin");
		const bob = await seedLocalUser("dm-bob");
		const key = await seedKey("dm-manage", ["manage"], boss.id);
		await seedSession("t2", bob.id);
		await openHitlRequest({ proposalId: "p-t2", sessionId: "t2" });
		const socket = await openSocket({ userId: boss.id, keyId: key.id, scopes: ["manage"] });
		const bus = broadcaster();
		await frameFor(bus, "t2");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(true);

		await getDb().update(users).set({ role: "user" }).where(eq(users.id, boss.id));
		await heartbeatTick();
		await frameFor(bus, "t2");
		expect(socket.closes).toEqual([]);
		expect("watcherOpen" in (socket.frames.at(-1)?.data.session ?? {})).toBe(false);
	});

	test("a refresh that fails drops the reader: the socket is told nothing until a refresh works", async () => {
		await seedSession("t3", null);
		await openHitlRequest({ proposalId: "p-t3", sessionId: "t3" });
		const socket = await openSocket({ scopes: ["*"] });
		const bus = broadcaster();
		await frameFor(bus, "t3");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(true);

		const select = spyOn(getDb(), "select").mockImplementation(() => {
			throw new Error("db down");
		});
		await heartbeatTick();
		select.mockRestore();
		await frameFor(bus, "t3");
		expect("watcherOpen" in (socket.frames.at(-1)?.data.session ?? {})).toBe(false);

		await heartbeatTick();
		await frameFor(bus, "t3");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(true);
	});
});

describe("frames for one session carry readings in delivery order", () => {
	test("lookups that finish in reverse order still deliver the later frame the later reading", async () => {
		await seedSession("o1", null);
		const socket = await openSocket({ scopes: ["*"] });
		const releases: Array<() => void> = [];
		const bus = broadcaster({
			annotate: (session) =>
				new Promise<Session>((resolve) => {
					const index = releases.length;
					releases.push(() => resolve({ ...session, watcherOpen: index === 0 } as Session));
				}),
		});
		const [row] = await getDb().select().from(sessions);
		const emit = () =>
			bus.emit("session_updated", mapSessionDto(row as never) as unknown as Session);
		emit();
		emit();
		await settle();
		// The chain starts the second lookup only after the first frame is out, so releasing the
		// second first can't happen: release in whatever order they have appeared.
		expect(releases).toHaveLength(1);
		releases[0]?.();
		await settle();
		expect(releases).toHaveLength(2);
		releases[1]?.();
		await settle();
		expect(socket.frames.map((f) => f.data.session.watcherOpen)).toEqual([true, false]);
	});
});

describe("overlapping authority refreshes: only the newest may apply", () => {
	/** The first read of key states waits for `release`; later reads, or `second`, go through as they are. */
	function slowFirstRead(second?: () => never) {
		const real = apiKeyModule.getApiKeyLiveStates;
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyOn(apiKeyModule, "getApiKeyLiveStates").mockImplementation(async (ids) => {
			calls += 1;
			if (calls === 1) {
				const stale = await real(ids); // read before the change below
				await gate;
				return stale;
			}
			if (second) return second();
			return real(ids);
		});
		return { release: () => release(), restore: () => spy.mockRestore() };
	}

	test("an older refresh that read an admin finishes after a demotion was applied: the stale admin reader is not restored", async () => {
		await setStoredMode("team");
		const boss = await seedLocalUser("rc-boss", "admin");
		const bob = await seedLocalUser("rc-bob");
		const key = await seedKey("rc-manage", ["manage"], boss.id);
		await seedSession("r1", bob.id);
		await openHitlRequest({ proposalId: "p-r1", sessionId: "r1" });
		const socket = await openSocket({ userId: boss.id, keyId: key.id, scopes: ["manage"] });
		const bus = broadcaster();
		const slow = slowFirstRead();
		try {
			const older = heartbeatTick(); // reads boss as admin, then waits
			await settle();
			await getDb().update(users).set({ role: "user" }).where(eq(users.id, boss.id));
			await heartbeatTick(); // the newer refresh applies the demotion
			slow.release();
			await older;
		} finally {
			slow.restore();
		}
		await frameFor(bus, "r1");
		expect("watcherOpen" in (socket.frames.at(-1)?.data.session ?? {})).toBe(false);
	});

	test("an older refresh that succeeded finishes after a newer one failed and cleared the reader: it does not bring it back", async () => {
		await seedSession("r2", null);
		await openHitlRequest({ proposalId: "p-r2", sessionId: "r2" });
		const key = await seedKey("rc-fail", ["manage"], null);
		const socket = await openSocket({ keyId: key.id, scopes: ["manage"] });
		const bus = broadcaster();
		const slow = slowFirstRead(() => {
			throw new Error("db down");
		});
		try {
			const older = heartbeatTick();
			await settle();
			await heartbeatTick(); // fails and clears
			slow.release();
			await older;
		} finally {
			slow.restore();
		}
		await frameFor(bus, "r2");
		expect("watcherOpen" in (socket.frames.at(-1)?.data.session ?? {})).toBe(false);
	});
});

describe("a slow annotator can't build a backlog", () => {
	test("a burst for one session leaves one row in flight and the latest waiting; events keep their place", async () => {
		await seedSession("b1", null);
		const socket = await openSocket({ scopes: ["*"] });
		const gates: Array<() => void> = [];
		let asked = 0;
		const bus = broadcaster({
			annotate: (session) => {
				asked += 1;
				return new Promise<Session>((resolve) => gates.push(() => resolve(session)));
			},
			annotateTimeoutMs: 10_000,
		});
		const [row] = await getDb().select().from(sessions);
		const emit = (n: number) =>
			bus.emit("session_updated", {
				...(mapSessionDto(row as never) as unknown as Session),
				displayName: `u${n}`,
			});
		socket.frames.length = 0;
		for (let n = 1; n <= 50; n++) emit(n);
		await settle();
		expect(asked).toBe(1); // only the first lookup has started
		bus.emit("session_event", { sessionId: "b1", event: { id: 1 } as never });
		emit(51);
		emit(52);
		gates[0]?.();
		await settle();
		// u1 is out; the 49 that waited behind it are one row: u50, then the event, then u52.
		gates[1]?.();
		await settle();
		gates[2]?.();
		await settle();
		const seen = socket.frames.map((f) =>
			f.type === "new_event" ? "event" : (f.data.session.displayName as string),
		);
		expect(seen).toEqual(["u1", "u50", "event", "u52"]);
		expect(asked).toBe(3);
	});
});
