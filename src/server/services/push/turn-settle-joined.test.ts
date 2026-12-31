/**
 * The settled "Your turn" push on the real path: a hook through `processHookEvent` (and, for one test, the real
 * HTTP routes), the real settle module on a manual scheduler, the real `dispatchEvent` and `PushService`, and a
 * fake relay that records what it was asked to post. Each post is opened with the device's own key, so the
 * assertions read what the phone would read.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import "../../db/__test_db.js";
import type { HookEventPayload } from "../../../shared/types.js";
import { asKey, deviceBody } from "../../test-utils/device-fixtures.js";
import { resetIdentityState } from "../../test-utils/identity-reset.js";
import { manualScheduler, quiesce } from "../../test-utils/manual-scheduler.js";
import {
	clearInstanceSettings,
	jsonRequest,
	seedKey,
	seedLocalUser,
} from "../../test-utils/team-fixtures.js";
import { HPKE_INFO, type PushPayload, type RelayEnvelope, pushAad } from "./hpke-seal.js";
import type { PushService as PushServiceType, RelayPoster } from "./push-service.js";
import type { RelayResult } from "./relay-client.js";
import type { PushDevice } from "./types.js";

const { config } = await import("../../config.js");
const { getDb, initializeDatabase } = await import("../../db/client.js");
const { mobileDeviceActivities, mobileDevices, sessions } = await import(
	"../../db/schema/index.js"
);
const { app } = await import("../../app.js");
const { processHookEvent } = await import("../event-processor.js");
const { configurePushRuntime, _resetDispatchForTest } = await import("./dispatch.js");
const { PushService } = await import("./push-service.js");
const { startPush, stopPush } = await import("./push-runtime.js");
const { isSessionQueueBusy } = await import("../../routes/ingest.js");
const { _resetDeviceLimitsForTest } = await import("../mobile-devices-service.js");
const turnSettle = await import("./turn-settle.js");

const suite = new CipherSuite({
	kem: new DhkemP256HkdfSha256(),
	kdf: new HkdfSha256(),
	aead: new Aes256Gcm(),
});
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
const quiet = { info: () => undefined, warn: () => undefined };
const SETTLE_MS = 30_000;
const originalSecretsKey = config.secretsKey;

beforeAll(() => initializeDatabase());

async function keyPair() {
	const pair = await suite.kem.generateKeyPair();
	const publicKey = Buffer.from(
		new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey)),
	).toString("base64url");
	const open = async (envelope: RelayEnvelope): Promise<PushPayload> => {
		const plaintext = await suite.open(
			{
				recipientKey: pair.privateKey,
				enc: b64(envelope.e),
				info: new TextEncoder().encode(HPKE_INFO),
			},
			b64(envelope.c),
			new TextEncoder().encode(pushAad(envelope.d, envelope.p)),
		);
		return JSON.parse(new TextDecoder().decode(plaintext)) as PushPayload;
	};
	return { publicKey, open };
}

/** A fake relay. `answer` decides each post's result; every post is kept with its opened payload. */
function fakeRelay(
	open: (envelope: RelayEnvelope) => Promise<PushPayload>,
	answer: (n: number) => RelayResult | Promise<RelayResult> = () => ({
		kind: "accepted",
		pushId: "p",
	}),
) {
	const posts: PushPayload[] = [];
	let calls = 0;
	const relay: RelayPoster = {
		postAlert: async (_token, request) => {
			posts.push(await open(request.envelope));
			return answer(++calls);
		},
		postLiveActivity: async () => ({ kind: "accepted", pushId: "p" }),
	};
	return { relay, posts };
}

let seq = 0;
async function setupDevice(prefs: PushDevice["prefs"] = {}) {
	const { publicKey, open } = await keyPair();
	const device: PushDevice = {
		id: `dev-${++seq}`,
		userId: "user-1",
		ownerlessKeyId: null,
		platform: "ios",
		relayDeviceId: `relayDevice${String(seq).padStart(12, "0")}`,
		sendTokenCiphertext: "send-token",
		kid: `kid-${seq}`,
		publicKey,
		clientServerRef: "srv-ref-1",
		prefs,
	};
	return { device, open };
}

function install(device: PushDevice, relay: RelayPoster): PushServiceType {
	const service = new PushService({
		relay,
		revocations: { deviceGone: () => {}, activityGone: () => {}, tokenRejected: () => {} },
		readSendToken: (stored) => stored,
		logger: quiet,
	});
	configurePushRuntime({
		targets: { resolve: async () => [device] },
		service,
		logger: quiet,
	});
	return service;
}

/** A few event-loop turns, for a test whose relay is deliberately stuck (so "everything finished" never comes). */
const spin = async (turns = 50) => {
	for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};

/**
 * Waits for a condition that depends on real I/O (a database round trip, an HTTP hop), re-checking on each
 * event-loop turn and every millisecond; it fails the test instead of hanging. It is not a delay: a passing run
 * returns the moment the condition holds.
 * It must never gate a negative assertion ("nothing was sent"): a condition that never becomes true is a timeout
 * here, and "nothing arrived yet" proves nothing. Use `ticks()` (everything in flight finished) for those.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!condition()) {
		if (performance.now() > deadline) throw new Error(`until(): ${what}`);
		await new Promise((r) => setTimeout(r, 1));
	}
}

let clock: ReturnType<typeof manualScheduler>;
const ticks = quiesce;

async function reset() {
	stopPush();
	turnSettle._resetTurnSettleForTest();
	_resetDispatchForTest();
	await getDb().delete(mobileDeviceActivities);
	await getDb().delete(mobileDevices);
	await getDb().delete(sessions).execute();
	await resetIdentityState();
	await clearInstanceSettings();
	_resetDeviceLimitsForTest();
	config.secretsKey = "joined-test-secrets-key";
}
beforeEach(async () => {
	await reset();
	clock = manualScheduler();
	turnSettle.startTurnSettle({ scheduler: clock.scheduler, isIngestBusy: () => false });
});
afterEach(async () => {
	await reset();
	config.secretsKey = originalSecretsKey;
	configurePushRuntime(null);
});

const hook = (sessionId: string, name: string, extra: Record<string, unknown> = {}) =>
	({ session_id: sessionId, hook_event_name: name, ...extra }) as HookEventPayload;

async function mkSession(sessionId: string) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			displayName: sessionId,
			agentType: "claude_code",
			status: "active",
			isWorking: false,
			startedAt: new Date().toISOString(),
			lastActivityAt: new Date().toISOString(),
			metadata: {},
		})
		.execute();
}
const stop = (id: string) => processHookEvent(hook(id, "Stop"), "claude_code");

const UNAVAILABLE: RelayResult = {
	kind: "unavailable",
	reason: "network",
	status: null,
	retryAfterSec: null,
};

describe("hook Stop, settle, real PushService, fake relay", () => {
	test("hook Stop, settle, real PushService, fake relay: one settled post, sealed NEEDS_YOU_TURN at active", async () => {
		const { device, open } = await setupDevice();
		const { relay, posts } = fakeRelay(open);
		install(device, relay);
		await mkSession("j1");
		await stop("j1");
		await ticks();
		expect(posts).toEqual([]); // nothing at the Stop: every-turn is off
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts).toHaveLength(1);
		expect(posts[0]).toMatchObject({
			t: "turn_completed",
			cat: "NEEDS_YOU_TURN",
			il: "active",
			sid: "j1",
		});
		expect(JSON.stringify(posts[0])).not.toContain("turnKey");
	});

	test("with TURN_ENDED on: one immediate every-turn post and no settled post", async () => {
		const { device, open } = await setupDevice({ categories: { TURN_ENDED: true } });
		const { relay, posts } = fakeRelay(open);
		install(device, relay);
		await mkSession("j2");
		await stop("j2");
		await ticks();
		expect(posts.map((p) => p.cat)).toEqual(["TURN_ENDED"]);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts.map((p) => p.cat)).toEqual(["TURN_ENDED"]); // superseded
	});

	test("a permission wait during the window gives no settled post", async () => {
		const { device, open } = await setupDevice();
		const { relay, posts } = fakeRelay(open);
		install(device, relay);
		await mkSession("j3");
		await stop("j3");
		await processHookEvent(
			hook("j3", "PermissionRequest", { tool_name: "Bash", tool_use_id: "perm" }),
			"claude_code",
		);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts.map((p) => p.cat)).toEqual(["NEEDS_YOU_PERMISSION"]);
	});

	test("a second finish 40 s later posts again", async () => {
		const { device, open } = await setupDevice();
		const { relay, posts } = fakeRelay(open);
		install(device, relay);
		await mkSession("j4");
		await stop("j4");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		await clock.advance(10_000);
		await processHookEvent(hook("j4", "UserPromptSubmit"), "claude_code");
		await stop("j4");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts.map((p) => p.cat)).toEqual(["NEEDS_YOU_TURN", "NEEDS_YOU_TURN"]);
	});

	test("a cancel while the alert is queued in the alert pool gives no post (skipped, stale): the recheck is before postAlert", async () => {
		const { device, open } = await setupDevice();
		const releases: (() => void)[] = [];
		const { relay, posts } = fakeRelay(open, (n) =>
			n <= 4
				? new Promise<RelayResult>((resolve) =>
						releases.push(() => resolve({ kind: "accepted", pushId: "p" })),
					)
				: { kind: "accepted", pushId: "p" },
		);
		const real = install(device, relay);
		const sent: string[] = [];
		configurePushRuntime({
			targets: { resolve: async () => [device] },
			service: {
				sendToDevices: (devices, event, opts) => {
					sent.push(event.type);
					return opts
						? real.sendToDevices(devices, event, opts)
						: real.sendToDevices(devices, event);
				},
			},
			logger: quiet,
		});
		// Four permission waits fill the pool's four workers and hold them in the relay call.
		const blockers = [1, 2, 3, 4].map((n) =>
			real.sendToDevices([device], { type: "permission_wait", sessionId: `block-${n}` }),
		);
		await until(() => posts.length >= 4, "the four blocking posts never reached the relay");
		expect(posts).toHaveLength(4);

		await mkSession("j5");
		await stop("j5");
		await clock.advance(SETTLE_MS + 1);
		// The settled alert is admitted and waits in the pool's line behind the four stuck posts.
		await until(
			() => sent.includes("turn_completed"),
			"the settled alert never reached the service",
		);
		await processHookEvent(hook("j5", "UserPromptSubmit"), "claude_code"); // the person came back
		for (const release of releases) release();
		await Promise.all(blockers);
		await ticks();
		expect(posts).toHaveLength(4); // the four blockers, and nothing for j5
		expect(posts.filter((p) => p.sid === "j5")).toEqual([]);
	});

	test("with TURN_ENDED on and that device's every-turn bucket exhausted, the settled post still goes out", async () => {
		const { device, open } = await setupDevice({ categories: { TURN_ENDED: true } });
		const { relay, posts } = fakeRelay(open);
		const service = install(device, relay);
		for (let i = 0; i < 5; i++) {
			await service.sendToDevices([device], {
				type: "turn_ended",
				sessionId: "j6",
				turnKey: `old-${i}`,
			});
		}
		expect(posts).toHaveLength(5);
		await mkSession("j6");
		await stop("j6"); // its every-turn push is session_limited
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts).toHaveLength(6);
		expect(posts[5]).toMatchObject({ cat: "NEEDS_YOU_TURN", il: "active", sid: "j6" });
	});

	test("a delayed or failed every-turn push still lets the settled push through; a slow successful one suppresses it", async () => {
		for (const outcome of ["failed", "slow"] as const) {
			const sid = `j7-${outcome}`;
			const { device, open } = await setupDevice({ categories: { TURN_ENDED: true } });
			let release: () => void = () => undefined;
			let n = 0;
			const { relay, posts } = fakeRelay(open, () => {
				if (++n > 1) return { kind: "accepted", pushId: "p" };
				return new Promise<RelayResult>((resolve) => {
					release = () =>
						resolve(outcome === "failed" ? UNAVAILABLE : { kind: "accepted", pushId: "p" });
				});
			});
			install(device, relay);
			await mkSession(sid);
			await stop(sid); // the every-turn push is now stuck in the relay
			await until(() => posts.length >= 1, "the every-turn push never reached the relay");
			await clock.advance(SETTLE_MS + 1); // the settle window passes while it is still stuck
			await spin();
			expect(posts).toHaveLength(1);
			release();
			await ticks();
			expect(posts.map((p) => p.cat)).toEqual(
				outcome === "failed" ? ["TURN_ENDED", "NEEDS_YOU_TURN"] : ["TURN_ENDED"],
			);
		}
	});

	test("simultaneous ends in two sessions on one device each push, and neither suppresses the other", async () => {
		const { device, open } = await setupDevice();
		const { relay, posts } = fakeRelay(open);
		install(device, relay);
		await mkSession("j8a");
		await mkSession("j8b");
		await Promise.all([stop("j8a"), stop("j8b")]);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(posts.map((p) => p.sid).sort()).toEqual(["j8a", "j8b"]);
	});
});

describe("http: register, opt in, hook Stop, settle, relay send", () => {
	test("http: register, opt in, hook Stop, settle, relay send", async () => {
		const { publicKey, open } = await keyPair();
		const posts: PushPayload[] = [];
		const relayServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const body = (await req.json()) as { envelope: RelayEnvelope };
				posts.push(await open(body.envelope));
				return new Response(JSON.stringify({ pushId: "11111111-2222-3333-4444-555555555555" }), {
					status: 202,
					headers: { "content-type": "application/json" },
				});
			},
		});
		try {
			const user = await seedLocalUser("joined-alice");
			const key = await seedKey("joined-respond", ["respond", "ingest"], user.id);
			const reg = await app.request(
				"/api/v1/devices",
				jsonRequest("POST", await deviceBody({ publicKey }), asKey(key.key)),
			);
			expect(reg.status).toBe(201);
			const { id } = (await reg.json()) as { id: string };
			startPush({ AGENTPULSE_PUSH_RELAY_URL: `http://127.0.0.1:${relayServer.port}` }, quiet);
			turnSettle.startTurnSettle({ scheduler: clock.scheduler }); // the real ingest-queue probe

			const stopHook = async (sessionId: string) => {
				const res = await app.request("/api/v1/hooks", {
					method: "POST",
					headers: new Headers({
						Authorization: `Bearer ${key.key}`,
						"Content-Type": "application/json",
						"X-Agent-Type": "claude_code",
					}),
					body: JSON.stringify(hook(sessionId, "Stop")),
				});
				expect(res.status).toBe(200);
				// The route answers before the hook is processed. The Stop is done once it armed its candidate and the
				// session's queue has drained, which is also what the fire-time check waits for.
				await until(
					() => turnSettle._candidateCountForTest() > 0 && !isSessionQueueBusy(sessionId),
					`the Stop for ${sessionId} was never processed`,
				);
			};
			const patch = (categories: Record<string, boolean>) =>
				app.request(
					`/api/v1/devices/${id}`,
					jsonRequest("PATCH", { prefs: { showContent: true, categories } }, asKey(key.key)),
				);

			// Opted out of every turn: nothing at the Stop, one settled post after the window.
			expect((await patch({ TURN_ENDED: false })).status).toBe(200);
			await stopHook("http-1");
			await ticks();
			expect(posts).toEqual([]);
			await clock.advance(SETTLE_MS + 1);
			await ticks();
			expect(posts.map((p) => [p.cat, p.il, p.sid])).toEqual([
				["NEEDS_YOU_TURN", "active", "http-1"],
			]);

			// Opted in: the every-turn push at once, and the settled one is superseded.
			expect((await patch({ TURN_ENDED: true })).status).toBe(200);
			// The target list is cached for a few seconds, so a fresh runtime reads the new prefs at once.
			startPush({ AGENTPULSE_PUSH_RELAY_URL: `http://127.0.0.1:${relayServer.port}` }, quiet);
			await stopHook("http-2");
			await ticks();
			expect(posts.map((p) => p.cat)).toEqual(["NEEDS_YOU_TURN", "TURN_ENDED"]);
			await clock.advance(SETTLE_MS + 1);
			await ticks();
			expect(posts.map((p) => p.cat)).toEqual(["NEEDS_YOU_TURN", "TURN_ENDED"]);
		} finally {
			stopPush();
			relayServer.stop(true);
		}
	});
});

describe("boot and restart", () => {
	const env = (settle: string | undefined, pending: string | undefined) => {
		for (const [name, value] of [
			["AGENTPULSE_PUSH_TURN_SETTLE_MS", settle],
			["AGENTPULSE_PUSH_TURN_PENDING_SETTLE_MS", pending],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
	afterEach(() => env(undefined, undefined));

	test("boot: startTurnSettle reads the env (non-numeric gives 30000, negative gives 0, over the max clamps) and stopTurnSettle leaves no candidate and nothing fires", async () => {
		const read = () => {
			turnSettle.startTurnSettle({ scheduler: clock.scheduler });
			return turnSettle.getTurnSettleWindows();
		};
		env(undefined, undefined);
		expect(read()).toEqual({ settleMs: 30_000, pendingSettleMs: 600_000 });
		env("abc", "");
		expect(read()).toEqual({ settleMs: 30_000, pendingSettleMs: 600_000 });
		env("-5", "-1");
		expect(read()).toEqual({ settleMs: 0, pendingSettleMs: 0 });
		env("99999999", "99999999999");
		expect(read()).toEqual({ settleMs: 600_000, pendingSettleMs: 3_600_000 });
		env("1500", "2500");
		expect(read()).toEqual({ settleMs: 1_500, pendingSettleMs: 2_500 });

		const fired: string[] = [];
		turnSettle.startTurnSettle({
			scheduler: clock.scheduler,
			onSettled: (info) => void fired.push(info.sessionId),
			readSettleState: async () => ({
				isWorking: false,
				lastAgentTurnCompletedAt: "2026-01-01T00:00:00.000Z",
				lastUserAcknowledgedAt: null,
				status: "active",
				isArchived: false,
				hasOpenWait: false,
			}),
		});
		turnSettle.noteStop("b1", {
			stopAt: "2026-01-01T00:00:00.000Z",
			turnKey: "e1",
			pending: "none",
		});
		expect(turnSettle._candidateCountForTest()).toBe(1);
		turnSettle.stopTurnSettle();
		expect(turnSettle._candidateCountForTest()).toBe(0);
		expect(turnSettle.getTurnSettleWindows()).toBeNull();
		await clock.advance(3_600_000);
		await ticks();
		expect(fired).toEqual([]);
	});

	test("restart: stop then start has no pending candidate and replays nothing", async () => {
		const fired: string[] = [];
		const overrides = {
			scheduler: clock.scheduler,
			onSettled: (info: { sessionId: string }) => void fired.push(info.sessionId),
		};
		turnSettle.startTurnSettle(overrides);
		turnSettle.noteStop("r1", {
			stopAt: "2026-01-01T00:00:00.000Z",
			turnKey: "e1",
			pending: "agent_work",
		});
		turnSettle.stopTurnSettle();
		turnSettle.startTurnSettle(overrides);
		expect(turnSettle._candidateCountForTest()).toBe(0);
		await clock.advance(3_600_000);
		await ticks();
		expect(fired).toEqual([]);
	});
});

describe("boot wiring guard", () => {
	test("index.ts starts the settle module and stops it in gracefulExit", async () => {
		const source = await Bun.file(new URL("../../index.ts", import.meta.url)).text();
		expect(source.match(/startTurnSettle\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
		const exit = source.slice(source.search(/async function gracefulExit/));
		expect(exit.slice(0, exit.indexOf("\n}\n"))).toContain("stopTurnSettle()");
	});
});
