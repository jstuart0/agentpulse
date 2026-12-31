/**
 * S12: why a session waits. `waitKind` and `watcherOpen` on rows, cards and detail, `attention=blocked`,
 * `stats.attention`, and who may be told about an open watcher request.
 *
 * With AP_CAPTURE_DIR set, the responses asserted here are also written there (with a manifest) for the iOS
 * decode test. The writer lives in this file only.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../db/__test_db.js";
import type { Session } from "../../shared/types.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import { markPassed } from "../test-utils/pass-log.js";
import {
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

setDefaultTimeout(60_000);

const { initializeDatabase, getDb } = await import("../db/client.js");
const { aiHitlRequests, sessions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { openHitlRequest } = await import("../services/ai/hitl-service.js");
const { _setOperationalCandidateCapForTest } = await import("../services/session-tracker.js");
const { LiveActivityPublisher } = await import("../services/push/live-activity-publisher.js");
const { stampMachine } = await import("../services/effective-machine.js");
const { stampWatcherOpen } = await import("../services/watcher-open.js");
const { mapSessionDto } = await import("../services/session-dto.js");
const { composeAnnotations, handleWsClose, handleWsOpen, handleWsMessage, initWsBroadcaster } =
	await import("../ws/handler.js");

beforeAll(() => initializeDatabase(), 60_000);

async function reset() {
	_setOperationalCandidateCapForTest(null);
	await getDb().delete(aiHitlRequests);
	await getDb().delete(sessions);
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset, 60_000);
afterEach(reset, 60_000);

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const PERMISSION = { permissionWait: { ids: ["t1"], anon: 0, prevStatus: null } };

// ── capture for the iOS decode test ───────────────────────────────────────────

const captured = new Map<string, { wireType: string; body: unknown }>();
const capture = (file: string, wireType: string, body: unknown) => {
	captured.set(file, { wireType, body });
};
afterAll(() => {
	const dir = process.env.AP_CAPTURE_DIR;
	if (!dir) return;
	mkdirSync(dir, { recursive: true });
	const serverSha = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
	for (const [file, { body }] of captured) {
		writeFileSync(join(dir, file), `${JSON.stringify(body, null, 2)}\n`);
	}
	const files = [...captured].map(([file, { wireType }]) => ({ file, wireType }));
	writeFileSync(join(dir, "capture.json"), `${JSON.stringify({ serverSha, files }, null, 2)}\n`);
});

// ── the world ──────────────────────────────────────────────────────────────────

async function world() {
	await setStoredMode("team");
	const alice = await seedLocalUser("sa-alice");
	const bob = await seedLocalUser("sa-bob");
	const admin = await seedLocalUser("sa-admin", "admin");
	return {
		alice,
		bob,
		admin,
		headers: {
			alice: await cookieHeadersFor(alice.id),
			bob: await cookieHeadersFor(bob.id),
			admin: await cookieHeadersFor(admin.id),
		},
	};
}

let n = 0;
async function seed(
	sessionId: string,
	ownerUserId: string | null,
	over: Record<string, unknown> = {},
) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			displayName: sessionId,
			agentType: "claude_code",
			status: "active",
			metadata: {},
			ownerUserId,
			lastActivityAt: ago(1_000 * ++n),
			...over,
		} as never);
}

const TURN = { lastAgentTurnCompletedAt: ago(3_600_000) };

async function get<T = Record<string, unknown>>(
	path: string,
	headers: Headers,
	status = 200,
): Promise<T> {
	const res = await app.request(`/api/v1${path}`, { headers });
	expect({ path, status: res.status }).toEqual({ path, status });
	return (await res.json()) as T;
}

interface Row {
	sessionId: string;
	operationalStatus: string;
	waitKind?: string;
	watcherOpen?: boolean;
}
interface ListBody {
	sessions: Row[];
	total: number;
	truncated?: boolean;
}
interface StatsBody {
	attention: { blocked: number; yourTurn: number; unknown: number; truncated: boolean };
	truncated: boolean;
}
const byId = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.sessionId, r]));

/** One session of each kind, all alice's, plus an open request on the acknowledged idle one. */
async function aliceKinds(aliceId: string) {
	await seed("k-permission", aliceId, { metadata: PERMISSION, isWorking: true });
	await seed("k-agent", aliceId, { semanticStatus: "waiting" });
	await seed("k-turn", aliceId, TURN);
	await seed("k-working", aliceId, { isWorking: true });
	await seed("k-idle", aliceId);
	await seed("k-held", aliceId, { ...TURN, lastUserAcknowledgedAt: ago(1_800_000) });
	await openHitlRequest({ proposalId: "p-held", sessionId: "k-held" });
}

describe("sessions-attention: the S12 shape (Decision 22)", () => {
	test("rows, cards and detail carry waitKind and watcherOpen for the owner", async () => {
		const w = await world();
		await aliceKinds(w.alice.id);

		const list = await get<ListBody>("/sessions", w.headers.alice);
		const rows = byId(list.sessions);
		expect(rows["k-permission"]).toMatchObject({
			operationalStatus: "waiting",
			waitKind: "permission",
			watcherOpen: false,
		});
		expect(rows["k-agent"]).toMatchObject({
			operationalStatus: "waiting",
			waitKind: "agent",
			watcherOpen: false,
		});
		expect(rows["k-turn"]).toMatchObject({
			operationalStatus: "waiting",
			waitKind: "turn",
			watcherOpen: false,
		});
		expect("waitKind" in (rows["k-working"] as object)).toBe(false);
		expect("waitKind" in (rows["k-idle"] as object)).toBe(false);
		expect("waitKind" in (rows["k-held"] as object)).toBe(false);
		expect(rows["k-held"]?.watcherOpen).toBe(true);
		expect(list.truncated).toBeUndefined();
		capture("list-owner.json", "SessionListResponse", list);

		const cards = await get<ListBody>("/sessions?view=card", w.headers.alice);
		const cardRows = byId(cards.sessions);
		expect(cardRows["k-turn"]).toMatchObject({ waitKind: "turn", watcherOpen: false });
		expect(cardRows["k-held"]?.watcherOpen).toBe(true);
		expect("waitKind" in (cardRows["k-idle"] as object)).toBe(false);
		capture("cards.json", "SessionCardListResponse", cards);

		const detail = await get<{ session: Row }>("/sessions/k-turn", w.headers.alice);
		expect(detail.session).toMatchObject({ waitKind: "turn", watcherOpen: false });
		const heldDetail = await get<{ session: Row }>("/sessions/k-held", w.headers.alice);
		expect(heldDetail.session.watcherOpen).toBe(true);
		expect("waitKind" in heldDetail.session).toBe(false);
		capture("detail.json", "SessionDetailResponse", detail);

		const stats = await get<StatsBody>("/sessions/stats", w.headers.alice);
		expect(stats.attention).toEqual({ blocked: 2, yourTurn: 2, unknown: 0, truncated: false });
		capture("stats.json", "DashboardStats", stats);
		for (const value of Object.values(stats.attention)) {
			expect(typeof value === "boolean" || (Number.isInteger(value) && value >= 0)).toBe(true);
		}

		const blocked = await get<ListBody>("/sessions?attention=blocked", w.headers.alice);
		expect(blocked.sessions.map((s) => s.sessionId).sort()).toEqual(["k-held", "k-permission"]);
		expect(blocked.total).toBe(2);
		expect(blocked.truncated).toBe(false);
		const operational = await get<ListBody>("/sessions?operational=waiting", w.headers.alice);
		expect(operational.truncated).toBe(false);
	});

	test("stats report a bounded scan as truncated", async () => {
		const w = await world();
		await aliceKinds(w.alice.id);
		_setOperationalCandidateCapForTest(2);
		const stats = await get<StatsBody>("/sessions/stats", w.headers.alice);
		expect(stats.truncated).toBe(true);
		expect(stats.attention.truncated).toBe(true);
		capture("stats-truncated.json", "DashboardStats", stats);
	});

	test("owner=all is the same reading as no owner", async () => {
		const w = await world();
		await aliceKinds(w.alice.id);
		const none = await get<ListBody>("/sessions?attention=blocked", w.headers.alice);
		const all = await get<ListBody>("/sessions?attention=blocked&owner=all", w.headers.alice);
		expect(all).toEqual({
			...none,
			ownerScope: (all as never as { ownerScope: unknown }).ownerScope,
		} as never);
		const statsNone = await get<StatsBody>("/sessions/stats", w.headers.alice);
		const statsAll = await get<StatsBody>("/sessions/stats?owner=all", w.headers.alice);
		expect(statsAll.attention).toEqual(statsNone.attention);
	});
});

describe("sessions-attention: who may be told about a request", () => {
	test("another member's request is withheld", async () => {
		const w = await world();
		await seed("b-held", w.bob.id, { ...TURN, lastUserAcknowledgedAt: ago(1_800_000) });
		await openHitlRequest({ proposalId: "p-b-held", sessionId: "b-held" });
		await seed("b-turn", w.bob.id, TURN);
		await openHitlRequest({ proposalId: "p-b-turn", sessionId: "b-turn" });
		await seed("a-turn", w.alice.id, TURN);

		// Bob sees his own request; so does an admin.
		const bobList = await get<ListBody>("/sessions", w.headers.bob);
		expect(byId(bobList.sessions)["b-held"]?.watcherOpen).toBe(true);
		const adminList = await get<ListBody>("/sessions", w.headers.admin);
		expect(byId(adminList.sessions)["b-held"]?.watcherOpen).toBe(true);
		capture("list-owner-team.json", "SessionListResponse", bobList);

		// Alice gets the rows, with the facts that come from the row itself, and no watcher flag.
		const aliceList = await get<ListBody>("/sessions", w.headers.alice);
		const rows = byId(aliceList.sessions);
		expect("watcherOpen" in (rows["b-held"] as object)).toBe(false);
		expect(rows["b-turn"]).toMatchObject({ waitKind: "turn" });
		expect("watcherOpen" in (rows["b-turn"] as object)).toBe(false);
		expect(rows["a-turn"]?.watcherOpen).toBe(false);
		capture("list-restricted.json", "SessionListResponse", aliceList);

		const aliceCards = await get<ListBody>("/sessions?view=card", w.headers.alice);
		expect("watcherOpen" in (byId(aliceCards.sessions)["b-turn"] as object)).toBe(false);
		const aliceDetail = await get<{ session: Row }>("/sessions/b-turn", w.headers.alice);
		expect("watcherOpen" in aliceDetail.session).toBe(false);
		expect(aliceDetail.session.waitKind).toBe("turn");

		// The Blocked list and the counts: nothing of Bob's reaches Alice, and his turn is Unknown to her.
		const aliceBlocked = await get<ListBody>("/sessions?attention=blocked", w.headers.alice);
		expect(aliceBlocked.sessions).toEqual([]);
		const aliceStats = await get<StatsBody>("/sessions/stats", w.headers.alice);
		expect(aliceStats.attention).toEqual({ blocked: 0, yourTurn: 1, unknown: 1, truncated: false });
		const adminBlocked = await get<ListBody>("/sessions?attention=blocked", w.headers.admin);
		expect(adminBlocked.sessions.map((s) => s.sessionId).sort()).toEqual(["b-held", "b-turn"]);
		const adminStats = await get<StatsBody>("/sessions/stats", w.headers.admin);
		expect(adminStats.attention).toEqual({ blocked: 2, yourTurn: 1, unknown: 0, truncated: false });

		// An ownerless service key is not a member: it is told nothing about any request.
		const service = await seedKey("sa-service", ["manage"], null);
		const keyed = await get<ListBody>(
			"/sessions",
			new Headers({ Authorization: `Bearer ${service.key}` }),
		);
		for (const row of keyed.sessions) expect("watcherOpen" in row).toBe(false);
		markPassed("sessions-attention > another member's request is withheld");
	});

	test("a filter the Blocked list can't honour is refused", async () => {
		const w = await world();
		const bad = await get<{ error: string; value: string; allowed: string[] }>(
			"/sessions?attention=yourTurn",
			w.headers.alice,
			400,
		);
		expect(bad).toEqual({ error: "invalid_attention", value: "yourTurn", allowed: ["blocked"] });
		for (const extra of ["operational=waiting", "status=active", "fields=sessionId"]) {
			const refused = await get<{ error: string; params: string[] }>(
				`/sessions?attention=blocked&${extra}`,
				w.headers.alice,
				400,
			);
			expect(refused.error).toBe("unsupported_combination");
			expect(refused.params[0]).toBe("attention");
		}
	});
});

describe("sessions-attention: a frame and a Live Activity state, as the app will decode them", () => {
	test("one session_updated frame and the content state with and without attention", async () => {
		await seed("c-frame", null, TURN);
		await openHitlRequest({ proposalId: "p-c", sessionId: "c-frame" });
		const frames: Array<{ type: string; data: unknown }> = [];
		const ws = {
			data: { userId: null, keyId: null, scopes: ["*"], profile: "web" },
			send: (message: string) => frames.push(JSON.parse(message)),
			close: () => undefined,
		};
		// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
		await handleWsOpen(ws as any);
		// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
		await handleWsMessage(ws as any, JSON.stringify({ type: "subscribe", channels: ["sessions"] }));
		const bus = new EventEmitter();
		// biome-ignore lint/suspicious/noExplicitAny: the structural bus the broadcaster takes
		initWsBroadcaster(bus as any, { annotate: composeAnnotations(stampMachine, stampWatcherOpen) });
		const [row] = await getDb().select().from(sessions);
		bus.emit("session_updated", mapSessionDto(row as never) as unknown as Session);
		await new Promise((resolve) => setTimeout(resolve, 80));
		// biome-ignore lint/suspicious/noExplicitAny: a minimal ServerWebSocket stand-in
		handleWsClose(ws as any);
		const frame = frames.find((f) => f.type === "session_updated");
		expect(frame).toBeDefined();
		const framed = (frame?.data as { session: Row }).session;
		expect(framed).toMatchObject({ waitKind: "turn", watcherOpen: true });
		capture("ws-frame.json", "SessionFrame", frame);

		const sent: Array<Record<string, unknown>> = [];
		const publish = async (view: Record<string, unknown>) => {
			const publisher = new LiveActivityPublisher({
				service: {
					sendActivityUpdate: async (d, u) => {
						sent.push(u.contentState);
						return { deviceId: d.id, slot: u.slot, status: "sent", pushId: null };
					},
				},
				store: { liveRows: async () => [], endRow: async () => undefined },
				readSession: async () =>
					({ ownerUserId: null, toolCount: 2, archived: false, ...view }) as never,
				eligibleDevices: async () => [],
				eligibleDevice: async () =>
					({
						device: { id: "d1", userId: "u", sendTokenCiphertext: "x" },
						role: "member",
					}) as never,
				readOwners: async (ids) => new Map(ids.map((id) => [id, null])),
				mode: async () => "solo",
				bus: new EventEmitter() as never,
			});
			await publisher.follow({
				deviceId: "d1",
				sessionId: "c-frame",
				slot: "s",
				generation: 1,
				startedAtMs: Date.now(),
			});
		};
		await publish({ status: "waiting", attention: "blocked", watcherOpen: true });
		await publish({ status: "working" });
		expect(sent[0]).toMatchObject({ status: "waiting", attention: "blocked" });
		expect("attention" in (sent[1] as object)).toBe(false);
		capture("content-state-attention.json", "ContentState", sent[0]);
		capture("content-state-plain.json", "ContentState", sent[1]);
	});
});
