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
	setAdminServiceKeyList,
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
	_setAuthorityLookupTimeoutForTest,
	broadcastTurnSettled,
	guardedHeartbeatTick,
	heartbeatTick,
	initWsBroadcaster,
	WS_CLOSE_AUTHORITY_CHANGED,
} = await import("./handler.js");
const apiKeyModule = await import("../auth/api-key.js");
const routePolicyModule = await import("../auth/route-scope-policy.js");
const serviceKeysModule = await import("../services/service-keys.js");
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
	close: () => void;
}

async function openSocket(identity: {
	userId?: string | null;
	keyId?: string | null;
	scopes: string[];
	profile?: "web" | "mobile";
}): Promise<Socket> {
	const frames: Socket["frames"] = [];
	const closes: Socket["closes"] = [];
	const ws = {
		data: {
			userId: identity.userId ?? null,
			keyId: identity.keyId ?? null,
			scopes: identity.scopes,
			profile:
				identity.profile ??
				(identity.scopes.includes("manage") || identity.scopes.includes("*") ? "web" : "mobile"),
		},
		send: (message: string) => frames.push(JSON.parse(message)),
		close: (code: number, reason: string) => closes.push({ code, reason }),
	};
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsOpen(ws as any);
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	await handleWsMessage(ws as any, JSON.stringify({ type: "subscribe", channels: ["sessions"] }));
	// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
	const close = () => handleWsClose(ws as any);
	closers.push(close);
	return { frames, closes, close };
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
		// The drain starts the second lookup only after the first batch is out, so releasing the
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

describe("restricted sockets take the same ticket: only the newest refresh applies", () => {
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
				const stale = await real(ids);
				await gate;
				return stale;
			}
			if (second && calls === 2) return second();
			return real(ids);
		});
		return { release: () => release(), restore: () => spy.mockRestore() };
	}
	const sessionRows = (socket: Socket, sessionId: string) =>
		socket.frames.filter((f) => f.data.session.sessionId === sessionId);

	test("an older sweep that read an admin finishes after a demotion: the stale admin reader is not restored", async () => {
		await setStoredMode("team");
		const boss = await seedLocalUser("rs-boss", "admin");
		const bob = await seedLocalUser("rs-bob");
		const key = await seedKey("rs-respond", ["respond"], boss.id);
		await seedSession("x1", bob.id);
		const socket = await openSocket({ userId: boss.id, keyId: key.id, scopes: ["respond"] });
		const bus = broadcaster();
		const slow = slowFirstRead();
		try {
			const older = heartbeatTick();
			await settle();
			await getDb().update(users).set({ role: "user" }).where(eq(users.id, boss.id));
			await heartbeatTick();
			slow.release();
			await older;
		} finally {
			slow.restore();
		}
		socket.frames.length = 0;
		await frameFor(bus, "x1");
		expect(sessionRows(socket, "x1")).toEqual([]);
	});

	test("an older sweep that succeeded finishes after a newer one failed: the cleared reader stays cleared", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("rf-bob");
		const key = await seedKey("rf-respond", ["respond"], bob.id);
		await seedSession("x2", bob.id);
		const socket = await openSocket({ userId: bob.id, keyId: key.id, scopes: ["respond"] });
		const bus = broadcaster();
		const slow = slowFirstRead(() => {
			throw new Error("db down");
		});
		try {
			const older = heartbeatTick();
			await settle();
			await heartbeatTick(); // fails: the reader is cleared
			slow.release();
			await older;
		} finally {
			slow.restore();
		}
		socket.frames.length = 0;
		await frameFor(bus, "x2");
		expect(sessionRows(socket, "x2")).toEqual([]);
	});

	test("a failed refresh alone drops the restricted reader: nothing is delivered until one succeeds", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("rn-bob");
		const key = await seedKey("rn-respond", ["respond"], bob.id);
		await seedSession("x3", bob.id);
		const socket = await openSocket({ userId: bob.id, keyId: key.id, scopes: ["respond"] });
		const bus = broadcaster();
		await frameFor(bus, "x3");
		expect(sessionRows(socket, "x3").length).toBeGreaterThan(0);
		const select = spyOn(getDb(), "select").mockImplementation(() => {
			throw new Error("db down");
		});
		await heartbeatTick();
		select.mockRestore();
		socket.frames.length = 0;
		await frameFor(bus, "x3");
		expect(sessionRows(socket, "x3")).toEqual([]);
		await heartbeatTick();
		await frameFor(bus, "x3");
		expect(sessionRows(socket, "x3").length).toBeGreaterThan(0);
	});

	test("a mixed sweep: a demotion applied between two overlapping sweeps leaves neither a restricted nor an unrestricted socket with the admin's reach", async () => {
		await setStoredMode("team");
		const boss = await seedLocalUser("rm-boss", "admin");
		const bob = await seedLocalUser("rm-bob");
		const respond = await seedKey("rm-respond", ["respond"], boss.id);
		const manage = await seedKey("rm-manage", ["manage"], boss.id);
		await seedSession("x4", bob.id);
		await openHitlRequest({ proposalId: "p-x4", sessionId: "x4" });
		const restricted = await openSocket({
			userId: boss.id,
			keyId: respond.id,
			scopes: ["respond"],
		});
		const plain = await openSocket({ userId: boss.id, keyId: manage.id, scopes: ["manage"] });
		const bus = broadcaster();
		const slow = slowFirstRead();
		try {
			const older = heartbeatTick();
			await settle();
			await getDb().update(users).set({ role: "user" }).where(eq(users.id, boss.id));
			await heartbeatTick();
			slow.release();
			await older;
		} finally {
			slow.restore();
		}
		restricted.frames.length = 0;
		plain.frames.length = 0;
		await frameFor(bus, "x4");
		expect(sessionRows(restricted, "x4")).toEqual([]);
		for (const frame of sessionRows(plain, "x4"))
			expect("watcherOpen" in frame.data.session).toBe(false);
	});
});

describe("batch annotation: one lookup per drain, every frame delivered in order", () => {
	type Frame = {
		type: string;
		data: Record<string, unknown> & { session: Record<string, unknown> };
	};
	/** An annotator whose lookups wait on gates the test opens, counting how many were asked. */
	function gatedAnnotator() {
		const gates: Array<() => void> = [];
		let asked = 0;
		return {
			annotate: (session: Session) => {
				asked += 1;
				return new Promise<Session>((resolve) =>
					gates.push(() => resolve({ ...session, watcherOpen: true } as Session)),
				);
			},
			asked: () => asked,
			/** Opens gates until nothing more is waiting. */
			async drainAll() {
				for (let spins = 0; spins < 400; spins++) {
					const next = gates.shift();
					if (!next) {
						await new Promise((r) => setTimeout(r, 5));
						if (gates.length === 0) return;
						continue;
					}
					next();
					await new Promise((r) => setTimeout(r, 5));
				}
			},
		};
	}
	const label = (f: Frame) =>
		f.type === "new_event"
			? `e${(f.data as { id?: number }).id}`
			: (f.data.session.displayName as string);

	async function rowFor(sessionId: string) {
		await seedSession(sessionId, null);
		const [row] = await getDb().select().from(sessions);
		return mapSessionDto(row as never) as unknown as Session;
	}

	test("50 updates behind a slow annotator all arrive, in order, from exactly 2 lookups", async () => {
		const base = await rowFor("bb1");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		for (let n = 1; n <= 50; n++) bus.emit("session_updated", { ...base, displayName: `u${n}` });
		await settle();
		await gated.drainAll();
		const seen = (socket.frames as unknown as Frame[]).map(label);
		expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => `u${i + 1}`));
		expect(gated.asked()).toBe(2);
	});

	test("an alternating update/event stream of 120 pairs drains from exactly 2 lookups, order intact", async () => {
		const base = await rowFor("bb2");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		const expected: string[] = [];
		for (let n = 1; n <= 120; n++) {
			bus.emit("session_updated", { ...base, displayName: `u${n}` });
			bus.emit("session_event", { sessionId: "bb2", event: { id: n } as never });
			expected.push(`u${n}`, `e${n}`);
		}
		await settle();
		await gated.drainAll();
		expect((socket.frames as unknown as Frame[]).map(label)).toEqual(expected);
		expect(gated.asked()).toBe(2);
	});

	test("working -> idle -> working and a permission open -> close each reach the client as separate frames", async () => {
		const base = await rowFor("bb3");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		// Behind a slow lookup: the turn-stopped alert needs the working -> idle edge; the hidden-tab
		// blocked alert needs the open permission wait.
		const steps = [
			{ operationalStatus: "working", waitKind: null },
			{ operationalStatus: "working", waitKind: "permission" },
			{ operationalStatus: "idle", waitKind: null },
			{ operationalStatus: "working", waitKind: null },
		];
		for (const step of steps) bus.emit("session_updated", { ...base, ...step } as Session);
		await settle();
		await gated.drainAll();
		const delivered = socket.frames.map((f) => ({
			operationalStatus: f.data.session.operationalStatus,
			waitKind: f.data.session.waitKind,
		}));
		expect(delivered).toEqual(steps);
	});

	test("a closed socket releases nothing it shouldn't: after a drain, a second socket still receives, with exact lookups", async () => {
		const base = await rowFor("bb4");
		const first = await openSocket({ scopes: ["*"] });
		const second = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		first.frames.length = 0;
		second.frames.length = 0;
		for (let n = 1; n <= 20; n++) bus.emit("session_updated", { ...base, displayName: `c${n}` });
		await gated.drainAll();
		expect(second.frames).toHaveLength(20);
		first.close();
		const firstSeen = first.frames.length;
		// The drain emptied and removed the session's queue, so a fresh frame starts a fresh drain.
		bus.emit("session_updated", { ...base, displayName: "after" });
		await gated.drainAll();
		expect((second.frames as unknown as Frame[]).map(label).at(-1)).toBe("after");
		expect(first.frames).toHaveLength(firstSeen);
		expect(gated.asked()).toBe(3); // the first row, the 19 behind it, then "after"
	});

	test("every row of a batch keeps its own fields and carries the batch's one lookup result", async () => {
		const base = await rowFor("bb5");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		const steps = [
			{ displayName: "first", operationalStatus: "working", waitKind: null },
			{ displayName: "r1", operationalStatus: "working", waitKind: "permission" },
			{ displayName: "r2", operationalStatus: "idle", waitKind: "turn" },
			{ displayName: "r3", operationalStatus: "working", waitKind: null },
		];
		for (const step of steps) bus.emit("session_updated", { ...base, ...step } as Session);
		await settle();
		await gated.drainAll();
		expect(
			socket.frames.map((f) => ({
				displayName: f.data.session.displayName,
				operationalStatus: f.data.session.operationalStatus,
				waitKind: f.data.session.waitKind,
				watcherOpen: f.data.session.watcherOpen,
			})),
		).toEqual(steps.map((step) => ({ ...step, watcherOpen: true })));
		expect(gated.asked()).toBe(2);
	});

	/** Rows and events queued behind a first row: u1 starts a drain; the rest wait and go out as one batch. */
	function emitMixedBatch(bus: TestBus, base: Session, sessionId: string) {
		bus.emit("session_updated", { ...base, displayName: "u1" });
		bus.emit("session_updated", { ...base, displayName: "u2" });
		bus.emit("session_event", { sessionId, event: { id: 1 } as never });
		bus.emit("session_updated", { ...base, displayName: "u3" });
		bus.emit("session_event", { sessionId, event: { id: 2 } as never });
		bus.emit("session_updated", { ...base, displayName: "u4" });
	}
	const MIXED_ORDER = ["u1", "u2", "e1", "u3", "e2", "u4"];

	test("a raw rejecting annotator: a multi-row batch with events still arrives in order, without watcherOpen", async () => {
		const base = await rowFor("bf1");
		const socket = await openSocket({ scopes: ["*"] });
		let asked = 0;
		const bus = broadcaster({
			annotate: () => {
				asked += 1;
				return Promise.reject(new Error("raw rejection"));
			},
			annotateTimeoutMs: 10_000,
		});
		socket.frames.length = 0;
		emitMixedBatch(bus, base, "bf1");
		await settle();
		expect((socket.frames as unknown as Frame[]).map(label)).toEqual(MIXED_ORDER);
		for (const f of socket.frames.filter((x) => x.type !== "new_event"))
			expect("watcherOpen" in f.data.session).toBe(false);
		expect(asked).toBe(2);
	});

	test("with no lookup allowed in flight (annotateMaxInFlight: 0) every frame still arrives in order, without watcherOpen", async () => {
		const base = await rowFor("bf2");
		const socket = await openSocket({ scopes: ["*"] });
		let asked = 0;
		const bus = broadcaster({
			annotate: async (session) => {
				asked += 1;
				return { ...session, watcherOpen: true } as Session;
			},
			annotateMaxInFlight: 0,
			annotateTimeoutMs: 10_000,
		});
		socket.frames.length = 0;
		emitMixedBatch(bus, base, "bf2");
		await settle();
		expect((socket.frames as unknown as Frame[]).map(label)).toEqual(MIXED_ORDER);
		for (const f of socket.frames.filter((x) => x.type !== "new_event"))
			expect("watcherOpen" in f.data.session).toBe(false);
		expect(asked).toBe(0);
	});

	test("an annotator that throws synchronously frees its in-flight slot: the next batch is still asked", async () => {
		const base = await rowFor("bf3");
		const socket = await openSocket({ scopes: ["*"] });
		let calls = 0;
		const bus = broadcaster({
			annotate: (session) => {
				calls += 1;
				if (calls === 1) throw new Error("sync throw");
				return Promise.resolve({ ...session, watcherOpen: true } as Session);
			},
			annotateMaxInFlight: 1,
			annotateTimeoutMs: 10_000,
		});
		socket.frames.length = 0;
		bus.emit("session_updated", { ...base, displayName: "a" });
		await settle();
		bus.emit("session_updated", { ...base, displayName: "b" });
		await settle();
		expect(socket.frames.map((f) => f.data.session.displayName)).toEqual(["a", "b"]);
		expect("watcherOpen" in (socket.frames[0]?.data.session ?? {})).toBe(false);
		expect(socket.frames[1]?.data.session.watcherOpen).toBe(true);
		expect(calls).toBe(2);
	});

	test("a created row followed by updates in one batch keeps its type and its place", async () => {
		const base = await rowFor("bc1");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		bus.emit("session_updated", { ...base, displayName: "lead" });
		bus.emit("session_created", { ...base, displayName: "made" });
		bus.emit("session_updated", { ...base, displayName: "then1" });
		bus.emit("session_updated", { ...base, displayName: "then2" });
		await settle();
		await gated.drainAll();
		expect(socket.frames.map((f) => [f.type, f.data.session.displayName])).toEqual([
			["session_updated", "lead"],
			["session_created", "made"],
			["session_updated", "then1"],
			["session_updated", "then2"],
		]);
	});

	test("events queued behind a row in flight form an event-only batch: delivered in order with no further lookup", async () => {
		const base = await rowFor("bc2");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		bus.emit("session_updated", { ...base, displayName: "row" });
		bus.emit("session_event", { sessionId: "bc2", event: { id: 1 } as never });
		bus.emit("session_event", { sessionId: "bc2", event: { id: 2 } as never });
		await settle();
		expect(socket.frames).toHaveLength(0); // held behind the row's lookup
		await gated.drainAll();
		expect((socket.frames as unknown as Frame[]).map(label)).toEqual(["row", "e1", "e2"]);
		expect(gated.asked()).toBe(1);
	});

	test("turn_settled is not held behind a session's queue", async () => {
		const base = await rowFor("bc3");
		const socket = await openSocket({ scopes: ["*"] });
		const gated = gatedAnnotator();
		const bus = broadcaster({ annotate: gated.annotate, annotateTimeoutMs: 10_000 });
		socket.frames.length = 0;
		bus.emit("session_updated", { ...base, displayName: "row" });
		await settle();
		await broadcastTurnSettled("bc3");
		expect(socket.frames.map((f) => f.type)).toEqual(["turn_settled"]); // the row is still waiting on its lookup
		await gated.drainAll();
		expect(socket.frames.map((f) => f.type)).toEqual(["turn_settled", "session_updated"]);
	});
});

describe("authority lookups have a deadline", () => {
	const restoreAfter: Array<() => void> = [];
	afterEach(() => {
		_setAuthorityLookupTimeoutForTest(null);
		for (const restore of restoreAfter.splice(0)) restore();
	});

	test("a hung lookup counts as a failure: both kinds of reader are cleared once the deadline passes", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("dl-bob");
		const respond = await seedKey("dl-respond", ["respond"], bob.id);
		const manage = await seedKey("dl-manage", ["manage"], bob.id);
		await seedSession("d1", bob.id);
		await openHitlRequest({ proposalId: "p-d1", sessionId: "d1" });
		const restricted = await openSocket({ userId: bob.id, keyId: respond.id, scopes: ["respond"] });
		const plain = await openSocket({ userId: bob.id, keyId: manage.id, scopes: ["manage"] });
		const bus = broadcaster();
		await frameFor(bus, "d1");
		expect(plain.frames.at(-1)?.data.session.watcherOpen).toBe(true);
		expect(restricted.frames.length).toBeGreaterThan(0);

		_setAuthorityLookupTimeoutForTest(50);
		const hung = spyOn(apiKeyModule, "getApiKeyLiveStates").mockImplementation(
			() => new Promise(() => undefined),
		);
		restoreAfter.push(() => hung.mockRestore());
		const started = performance.now();
		await heartbeatTick();
		expect(performance.now() - started).toBeLessThan(5_000);
		hung.mockRestore();

		restricted.frames.length = 0;
		plain.frames.length = 0;
		await frameFor(bus, "d1");
		expect(restricted.frames).toEqual([]);
		for (const f of plain.frames) expect("watcherOpen" in f.data.session).toBe(false);
	});

	test("heartbeat sweeps don't pile up: a tick starts only when the last one has finished", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("hb-bob");
		const respond = await seedKey("hb-respond", ["respond"], bob.id);
		await openSocket({ userId: bob.id, keyId: respond.id, scopes: ["respond"] });
		const real = apiKeyModule.getApiKeyLiveStates;
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyOn(apiKeyModule, "getApiKeyLiveStates").mockImplementation(async (ids) => {
			calls += 1;
			await gate;
			return real(ids);
		});
		restoreAfter.push(() => spy.mockRestore());
		const first = guardedHeartbeatTick();
		await settle();
		expect(await guardedHeartbeatTick()).toBe(false);
		expect(await guardedHeartbeatTick()).toBe(false);
		release();
		expect(await first).toBe(true);
		expect(calls).toBe(1); // one sweep, one restricted read; the later ticks never started
		expect(await guardedHeartbeatTick()).toBe(true);
	});

	test("a mode change is caught even after a failed refresh cleared the reader", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("md-bob");
		const respond = await seedKey("md-respond", ["respond"], bob.id);
		const socket = await openSocket({ userId: bob.id, keyId: respond.id, scopes: ["respond"] });
		const select = spyOn(getDb(), "select").mockImplementation(() => {
			throw new Error("db down");
		});
		await heartbeatTick(); // fails: the reader is cleared
		select.mockRestore();
		await setStoredMode("solo");
		await heartbeatTick();
		expect(socket.closes).toEqual([
			{ code: WS_CLOSE_AUTHORITY_CHANGED, reason: "instance_mode_changed" },
		]);
	});
});

describe("a refresh's post-await ticket checks", () => {
	test("a restricted refresh whose role lookup finishes late can't restore the role it read", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("pa-bob");
		const carol = await seedLocalUser("pa-carol");
		const key = await seedKey("pa-respond", ["respond"], bob.id);
		await seedSession("pa1", carol.id);
		const socket = await openSocket({ userId: bob.id, keyId: key.id, scopes: ["respond"] });
		const bus = broadcaster();
		const real = routePolicyModule.resolveEffectiveRole;
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyOn(routePolicyModule, "resolveEffectiveRole").mockImplementation(
			async (...args) => {
				calls += 1;
				if (calls === 1) {
					await gate;
					return "admin";
				}
				return real(...args);
			},
		);
		try {
			const older = heartbeatTick();
			await settle();
			await heartbeatTick();
			release();
			await older;
		} finally {
			spy.mockRestore();
		}
		socket.frames.length = 0;
		await frameFor(bus, "pa1");
		expect(socket.frames.filter((f) => f.data.session.sessionId === "pa1")).toEqual([]);
	});

	test("an ownerless manage key's watcher refresh whose admin-list read finishes late can't restore admin reach", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("pw-bob");
		const key = await seedKey("pw-manage", ["manage"], null);
		await setAdminServiceKeyList([key.id]);
		await seedSession("pw1", bob.id);
		await openHitlRequest({ proposalId: "p-pw1", sessionId: "pw1" });
		const socket = await openSocket({ keyId: key.id, scopes: ["manage"] });
		const bus = broadcaster();
		await frameFor(bus, "pw1");
		expect(socket.frames.at(-1)?.data.session.watcherOpen).toBe(true); // admin reach to begin with

		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyOn(serviceKeysModule, "getAdminServiceKeyIds").mockImplementation(async () => {
			calls += 1;
			if (calls === 1) {
				await gate;
				return [key.id]; // the stale answer
			}
			return []; // the key has since lost admin
		});
		try {
			const older = heartbeatTick();
			await settle();
			await heartbeatTick();
			release();
			await older;
		} finally {
			spy.mockRestore();
		}
		await frameFor(bus, "pw1");
		expect("watcherOpen" in (socket.frames.at(-1)?.data.session ?? {})).toBe(false);
	});

	test("a mixed sweep gated on the unrestricted read: a stale admin read can't restore reach to either socket", async () => {
		await setStoredMode("team");
		const boss = await seedLocalUser("mx-boss", "admin");
		const bob = await seedLocalUser("mx-bob");
		const respond = await seedKey("mx-respond", ["respond"], boss.id);
		const manage = await seedKey("mx-manage", ["manage"], boss.id);
		await seedSession("mx1", bob.id);
		await openHitlRequest({ proposalId: "p-mx1", sessionId: "mx1" });
		const restricted = await openSocket({
			userId: boss.id,
			keyId: respond.id,
			scopes: ["respond"],
		});
		const plain = await openSocket({ userId: boss.id, keyId: manage.id, scopes: ["manage"] });
		const bus = broadcaster();
		const real = apiKeyModule.getApiKeyLiveStates;
		let held = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyOn(apiKeyModule, "getApiKeyLiveStates").mockImplementation(async (ids) => {
			if (!held && ids.includes(manage.id)) {
				held = true;
				const stale = await real(ids); // read while boss is still an admin
				await gate;
				return stale;
			}
			return real(ids);
		});
		try {
			const older = heartbeatTick(); // the restricted read goes through; the unrestricted one is held
			await settle();
			expect(held).toBe(true);
			await getDb().update(users).set({ role: "user" }).where(eq(users.id, boss.id));
			await heartbeatTick();
			release();
			await older;
		} finally {
			spy.mockRestore();
		}
		restricted.frames.length = 0;
		plain.frames.length = 0;
		await frameFor(bus, "mx1");
		expect(restricted.frames.filter((f) => f.data.session.sessionId === "mx1")).toEqual([]);
		for (const f of plain.frames) expect("watcherOpen" in f.data.session).toBe(false);
	});

	test("a turn_settled whose owner read is under way doesn't reach a socket whose reader was cleared meanwhile", async () => {
		await setStoredMode("team");
		const bob = await seedLocalUser("ts-bob");
		const key = await seedKey("ts-respond", ["respond"], bob.id);
		await seedSession("ts1", bob.id);
		const socket = await openSocket({
			userId: bob.id,
			keyId: key.id,
			scopes: ["respond"],
			profile: "web",
		});
		await broadcastTurnSettled("ts1");
		expect(socket.frames.map((f) => f.type)).toContain("turn_settled"); // control: it reaches its reader
		socket.frames.length = 0;

		const real = getDb().select.bind(getDb());
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		/** A query builder whose result is held until the gate opens. */
		const held = (builder: object): object =>
			new Proxy(builder, {
				get(target, prop) {
					if (prop === "then") {
						return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
							gate.then(() => Promise.resolve(target).then(ok, bad));
					}
					const value = (target as Record<string | symbol, unknown>)[prop];
					return typeof value === "function"
						? (...args: unknown[]) => held(value.apply(target, args))
						: value;
				},
			});
		const select = spyOn(getDb(), "select").mockImplementation(((...args: unknown[]) => {
			calls += 1;
			// biome-ignore lint/suspicious/noExplicitAny: forwarding to the real builder
			if (calls === 1) return held((real as any)(...args));
			throw new Error("db down");
		}) as never);
		try {
			const delivery = broadcastTurnSettled("ts1");
			await settle();
			await heartbeatTick(); // every read fails: the socket's reader is cleared
			release();
			await delivery.catch(() => undefined);
		} finally {
			select.mockRestore();
		}
		expect(socket.frames.map((f) => f.type)).not.toContain("turn_settled");
	});
});
