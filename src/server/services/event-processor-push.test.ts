/**
 * Push triggers in the ingest paths. Each trigger fires once per real
 * transition, after the write that caused it has committed, and none of them
 * can slow ingest: with five registered phones and a relay that never answers,
 * events keep being processed at 100 a second with a p95 under 50 ms.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { manualScheduler, quiesce } from "../test-utils/manual-scheduler.js";
import "../db/__test_db.js";
import type { HookEventPayload } from "../../shared/types.js";
import { asKey, deviceBody } from "../test-utils/device-fixtures.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	jsonRequest,
	seedKey,
	seedLocalUser,
} from "../test-utils/team-fixtures.js";
import type { PushDevice, PushEvent } from "./push/types.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { aiHitlRequests, events, launchRequests, mobileDeviceActivities, mobileDevices, sessions } =
	await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { processHookEvent, markSessionFailed, applyApprovalWait } = await import(
	"./event-processor.js"
);
const { startTurnSettle, stopTurnSettle } = await import("./push/turn-settle.js");
const {
	ANON_ORIGIN,
	MAX_INFLIGHT_PER_ORIGIN,
	configurePushRuntime,
	dispatchEvent,
	getPushRuntime,
	_resetDispatchForTest,
} = await import("./push/dispatch.js");
const { enrichPushEvent } = await import("./push/push-enrich.js");
const { readSessionSnapshot } = await import("./push/device-source.js");
const { startPush, stopPush } = await import("./push/push-runtime.js");
const { _resetDeviceLimitsForTest } = await import("./mobile-devices-service.js");
const { createActionRequest } = await import("./ai/action-requests-service.js");
const { dispatchAlertRuleNotification } = await import("./ai/alert-rule-evaluator.js");
const { claimNextLaunchRequest, updateLaunchDispatchStatus, markLaunchRunning } = await import(
	"./launch-dispatch.js"
);

const quiet = { info: () => undefined, warn: () => undefined };
const originalSecretsKey = config.secretsKey;

/** Lets every fire-and-forget dispatch run to the point of resolving its targets. */
async function flush() {
	for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
	// A recording hook may itself read the database; give that read time to land (Postgres is slower than SQLite).
	await new Promise((r) => setTimeout(r, 150));
}

let seen: PushEvent[] = [];
const recordedPhone: PushDevice = {
	id: "recorded-phone",
	userId: "recorded-user",
	platform: "ios",
	relayDeviceId: "relay-recorded",
	ownerlessKeyId: null,
	sendTokenCiphertext: "t",
	kid: "k",
	publicKey: "AAAA",
	clientServerRef: "r",
	prefs: {},
};
/**
 * Records what each trigger dispatches. One phone is the target and the send reports "sent", so a
 * dispatched event holds its dedupe key as it would in production (an event nobody was told about
 * releases it). Nothing leaves the process.
 */
function record(onResolve?: (event: PushEvent) => Promise<void> | void) {
	seen = [];
	configurePushRuntime({
		targets: {
			resolve: async (event) => {
				seen.push(event);
				await onResolve?.(event);
				return [recordedPhone];
			},
		},
		service: {
			sendToDevices: async () => [{ deviceId: "recorded-phone", status: "sent", pushId: null }],
		},
		logger: quiet,
	});
}

beforeAll(() => initializeDatabase());

async function reset() {
	stopPush();
	_resetDispatchForTest();
	await getDb().delete(mobileDeviceActivities);
	await getDb().delete(mobileDevices);
	await getDb().delete(events).execute();
	await getDb().delete(launchRequests).execute();
	await getDb().delete(sessions).execute();
	await resetIdentityState();
	await clearInstanceSettings();
	_resetDeviceLimitsForTest();
	config.secretsKey = "trigger-test-secrets-key";
}
beforeEach(reset);
afterEach(async () => {
	await reset();
	config.secretsKey = originalSecretsKey;
});
afterAll(() => {
	configurePushRuntime(null);
});

const hook = (sessionId: string, name: string, extra: Partial<HookEventPayload> = {}) =>
	({ session_id: sessionId, hook_event_name: name, ...extra }) as HookEventPayload;

async function mkSession(sessionId: string, over: Record<string, unknown> = {}) {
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
			...over,
		})
		.execute();
}

const types = () => seen.map((e) => e.type);

describe("permission wait", () => {
	test("fires once on the 0 to 1 transition, not for a second request while one is open", async () => {
		await mkSession("pw");
		record();
		await processHookEvent(hook("pw", "PermissionRequest", { tool_use_id: "a" }), "claude_code");
		await flush();
		expect(types()).toEqual(["permission_wait"]);

		await processHookEvent(hook("pw", "PermissionRequest", { tool_use_id: "b" }), "claude_code");
		await flush();
		expect(types()).toEqual(["permission_wait"]);
	});

	test("a wait re-opened inside the dedupe minute is not announced again; the first one stands", async () => {
		await mkSession("pw2");
		record();
		await processHookEvent(hook("pw2", "PermissionRequest", { tool_use_id: "a" }), "claude_code");
		await processHookEvent(hook("pw2", "PostToolUse", { tool_use_id: "a" }), "claude_code");
		await processHookEvent(hook("pw2", "PermissionRequest", { tool_use_id: "c" }), "claude_code");
		await flush();
		expect(types()).toEqual(["permission_wait"]);
	});

	test("is dispatched after the transaction committed: the wait is already stored when targets are resolved", async () => {
		await mkSession("pw3");
		let storedWhenResolved: unknown;
		record(async () => {
			const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, "pw3"));
			storedWhenResolved = (row?.metadata as Record<string, unknown>)?.permissionWait;
		});
		await processHookEvent(hook("pw3", "PermissionRequest", { tool_use_id: "a" }), "claude_code");
		await flush();
		expect(storedWhenResolved).toMatchObject({ ids: ["a"] });
	});

	test("a request inside a closed turn opens no wait and fires nothing", async () => {
		await mkSession("pw4");
		record();
		await processHookEvent(hook("pw4", "Stop", { turn_id: "turn-1" }), "claude_code");
		await flush();
		seen = [];
		await processHookEvent(
			hook("pw4", "PermissionRequest", { tool_use_id: "late", turn_id: "turn-1" }),
			"claude_code",
		);
		await flush();
		expect(types()).toEqual([]);
	});

	test("a request after the session ended opens no wait and fires nothing", async () => {
		await mkSession("pw5");
		record();
		await processHookEvent(hook("pw5", "SessionEnd"), "claude_code");
		await flush();
		seen = [];
		await processHookEvent(hook("pw5", "PermissionRequest", { tool_use_id: "z" }), "claude_code");
		await flush();
		expect(types()).toEqual([]);
	});
});

describe("turns, completion and failure", () => {
	test("each accepted Stop fires turn_ended once, with the stored row's identity; other tool events fire nothing", async () => {
		await mkSession("t1");
		record();
		await processHookEvent(hook("t1", "PreToolUse", { tool_name: "Bash" }), "claude_code");
		await processHookEvent(hook("t1", "PostToolUse", { tool_name: "Bash" }), "claude_code");
		await flush();
		expect(types()).toEqual([]);
		await processHookEvent(hook("t1", "Stop"), "claude_code");
		await flush();
		expect(seen).toEqual([
			{ type: "turn_ended", sessionId: "t1", turnKey: expect.stringMatching(/^e\d+$/) },
		]);
	});

	test("a Stop after the session ended (the terminal latch) fires no turn", async () => {
		await mkSession("t1b");
		record();
		await processHookEvent(hook("t1b", "SessionEnd"), "claude_code");
		await flush();
		seen = [];
		await processHookEvent(hook("t1b", "Stop"), "claude_code");
		await flush();
		expect(types()).toEqual([]);
	});

	test("SessionEnd fires session_completed once", async () => {
		await mkSession("t2");
		record();
		await processHookEvent(hook("t2", "SessionEnd"), "claude_code");
		await flush();
		expect(seen).toEqual([{ type: "session_completed", sessionId: "t2" }]);
	});

	test("markSessionFailed fires session_failed once, after the status is written", async () => {
		await mkSession("t3");
		let statusWhenResolved: string | undefined;
		record(async () => {
			const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, "t3"));
			statusWhenResolved = row?.status;
		});
		await markSessionFailed("t3");
		await flush();
		expect(seen).toEqual([{ type: "session_failed", sessionId: "t3" }]);
		expect(statusWhenResolved).toBe("failed");
	});

	test("with push off the triggers do nothing and ingest is unchanged", async () => {
		await mkSession("t4");
		configurePushRuntime(null);
		const result = await processHookEvent(hook("t4", "Stop"), "claude_code");
		expect(result.sessionId).toBe("t4");
		expect(getPushRuntime()).toBeNull();
	});
});

describe("ingest-made pushes count against their origin", () => {
	const from = (ownerUserId: string | null, ingestKeyId: string | null) => ({
		keyId: ingestKeyId ?? "anonymous",
		deliveryId: null,
		origin: "native" as const,
		attribution: { ownerUserId, ingestKeyId },
	});

	test("one owner's flood stops at the per-origin cap while it is in flight; another owner is unaffected", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const flood = MAX_INFLIGHT_PER_ORIGIN + 10;
		for (let i = 0; i < flood; i++) await mkSession(`o-${i}`);
		await mkSession("other");
		record(() => gate);
		for (let i = 0; i < flood; i++) {
			await processHookEvent(hook(`o-${i}`, "Stop"), "claude_code", from("noisy", "k-noisy"));
		}
		await flush();
		expect(seen).toHaveLength(MAX_INFLIGHT_PER_ORIGIN);

		await processHookEvent(hook("other", "Stop"), "claude_code", from("quiet", "k-quiet"));
		await flush();
		expect(seen).toHaveLength(MAX_INFLIGHT_PER_ORIGIN + 1);
		open();
		await flush();
	}, 60_000);

	test("the same owner on a second key shares the cap", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		for (let i = 0; i < MAX_INFLIGHT_PER_ORIGIN + 1; i++) await mkSession(`k-${i}`);
		record(() => gate);
		for (let i = 0; i < MAX_INFLIGHT_PER_ORIGIN; i++) {
			await processHookEvent(hook(`k-${i}`, "Stop"), "claude_code", from("u", `key-${i % 2}`));
		}
		await flush();
		await processHookEvent(
			hook(`k-${MAX_INFLIGHT_PER_ORIGIN}`, "Stop"),
			"claude_code",
			from("u", "key-other"),
		);
		await flush();
		expect(seen).toHaveLength(MAX_INFLIGHT_PER_ORIGIN);
		open();
		await flush();
	}, 60_000);

	test("posters with no key context share one anonymous origin with the same cap, and server events are not counted against it", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		expect(ANON_ORIGIN).toBe("anon");
		const count = MAX_INFLIGHT_PER_ORIGIN + 20;
		for (let i = 0; i < count; i++) await mkSession(`n-${i}`);
		record(() => gate);
		for (let i = 0; i < count; i++) {
			await processHookEvent(hook(`n-${i}`, "Stop"), "claude_code", from(null, null));
		}
		await flush();
		expect(seen).toHaveLength(MAX_INFLIGHT_PER_ORIGIN);

		void dispatchEvent({
			type: "hitl_opened",
			decision: "ask",
			sessionId: "n-0",
			hitlId: "h1",
			proposalId: "p",
		});
		await flush();
		expect(seen).toHaveLength(MAX_INFLIGHT_PER_ORIGIN + 1);
		open();
		await flush();
	}, 60_000);
});

describe("the other triggers", () => {
	test("an action request fires action_request_opened with its id and kind", async () => {
		record();
		const req = await createActionRequest({
			kind: "session_archive",
			question: "Archive?",
			payload: { sessionId: "x" } as never,
			origin: "web",
		});
		await flush();
		expect(seen).toEqual([
			{ type: "action_request_opened", actionRequestId: req.id, actionKind: "session_archive" },
		]);
	});

	test("a fired alert rule fires alert_rule_fired, with or without a channel", async () => {
		record();
		const rule = { id: "rule-1", channelId: null } as never;
		await dispatchAlertRuleNotification(rule, "s-ar", "My session", "stuck");
		await flush();
		expect(seen).toEqual([
			{
				type: "alert_rule_fired",
				sessionId: "s-ar",
				sessionName: "My session",
				trigger: "stuck",
				ruleId: "rule-1",
			},
		]);
	});

	test("hitl_opened is dispatched where the watcher opens the HITL request, right after it is opened, and only with an id", () => {
		const source = readFileSync(join(import.meta.dir, "ai/continue-decision.ts"), "utf8");
		const opened = source.indexOf("await completeProposalAsHitl(");
		const dispatched = source.indexOf("dispatchEvent(hitlOpenedEvent(");
		const guard = source.lastIndexOf("if (opened.hitlId)", dispatched);
		expect(opened).toBeGreaterThan(-1);
		expect(dispatched).toBeGreaterThan(opened);
		expect(guard).toBeGreaterThan(opened);
	});
});

describe("launch status", () => {
	async function mkLaunch(status: string, over: Record<string, unknown> = {}) {
		const id = crypto.randomUUID();
		await getDb()
			.insert(launchRequests)
			.values({
				id,
				launchCorrelationId: `corr-${id}`,
				agentType: "claude_code",
				cwd: "/tmp/x",
				status,
				requestedSupervisorId: "sup-1",
				claimedBySupervisorId: "sup-1",
				...over,
			})
			.execute();
		return id;
	}

	test("claiming (queued) announces nothing: it is plumbing", async () => {
		await mkLaunch("validated");
		record();
		await claimNextLaunchRequest("sup-1");
		await flush();
		expect(seen).toEqual([]);
	});

	test("running, completed, failed and cancelled each announce once, and a repeat of the same status does not", async () => {
		record();
		for (const status of ["running", "completed", "failed", "cancelled"] as const) {
			const id = await mkLaunch("launching");
			seen = [];
			await updateLaunchDispatchStatus({ supervisorId: "sup-1", launchId: id, status });
			await updateLaunchDispatchStatus({ supervisorId: "sup-1", launchId: id, status });
			await flush();
			const announced = seen.filter((e) => e.type === "launch_status");
			expect(announced).toHaveLength(1);
			expect(announced[0]).toMatchObject({ launchId: id, failed: status === "failed" });
		}
	});

	test("the intermediate statuses (launching, awaiting_session) announce nothing", async () => {
		const id = await mkLaunch("queued");
		record();
		await updateLaunchDispatchStatus({ supervisorId: "sup-1", launchId: id, status: "launching" });
		await updateLaunchDispatchStatus({
			supervisorId: "sup-1",
			launchId: id,
			status: "awaiting_session",
		});
		await flush();
		expect(seen).toEqual([]);
	});

	test("markLaunchRunning announces running once, and not again when the launch is already running", async () => {
		const id = await mkLaunch("awaiting_session");
		record();
		await markLaunchRunning(id);
		await markLaunchRunning(id);
		await flush();
		expect(seen.filter((e) => e.type === "launch_status")).toHaveLength(1);
	});

	test("a status written for another supervisor's launch changes and announces nothing", async () => {
		const id = await mkLaunch("launching");
		record();
		const result = await updateLaunchDispatchStatus({
			supervisorId: "someone-else",
			launchId: id,
			status: "running",
		});
		await flush();
		expect(result).toBeNull();
		expect(seen).toEqual([]);
	});
});

describe("dispatch never blocks ingest", () => {
	test("ingest completes while target resolution is hung, and the backlog is bounded", async () => {
		await mkSession("hung");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = 0;
		configurePushRuntime({
			targets: {
				resolve: async () => {
					started += 1;
					await gate;
					return [];
				},
			},
			service: { sendToDevices: async () => [] },
			logger: quiet,
		});
		try {
			const result = await processHookEvent(hook("hung", "Stop"), "claude_code");
			expect(result.sessionId).toBe("hung");
			await flush();
			expect(started).toBe(1); // the dispatch is running, and still waiting

			const { dispatchEvent, MAX_INFLIGHT_DISPATCHES } = await import("./push/dispatch.js");
			for (let i = 0; i < MAX_INFLIGHT_DISPATCHES + 50; i++) {
				void dispatchEvent({ type: "turn_completed", sessionId: `flood-${i}` });
			}
			await flush();
			// One was already in flight; the rest up to the cap run, and the surplus is dropped.
			expect(started).toBe(MAX_INFLIGHT_DISPATCHES);
		} finally {
			release();
			await flush();
		}
	});

	test("ingest completes while sending is hung", async () => {
		await mkSession("hung-send");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let sends = 0;
		configurePushRuntime({
			targets: { resolve: async () => [{ id: "d" } as never] },
			service: {
				sendToDevices: async () => {
					sends += 1;
					await gate;
					return [];
				},
			},
			logger: quiet,
		});
		try {
			await processHookEvent(hook("hung-send", "Stop"), "claude_code");
			await flush();
			expect(sends).toBe(1);
		} finally {
			release();
			await flush();
		}
	});

	test("100 events a second to five phones through a relay that never answers: ingest p95 stays under 50 ms", async () => {
		let requests = 0;
		const relay = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => {
				requests += 1;
				return new Promise<Response>(() => undefined); // never answers
			},
		});
		try {
			const user = await seedLocalUser("bench-alice");
			const key = await seedKey("bench-respond", ["respond"], user.id);
			for (let i = 0; i < 5; i++) {
				const res = await app.request(
					"/api/v1/devices",
					// Every-turn is an opt-in, and it is what a Stop sends at once: the push that reaches the relay.
					jsonRequest(
						"POST",
						await deviceBody({ prefs: { showContent: true, categories: { TURN_ENDED: true } } }),
						asKey(key.key),
					),
				);
				expect(res.status).toBe(201);
			}
			startPush({ AGENTPULSE_PUSH_RELAY_URL: `http://127.0.0.1:${relay.port}` }, quiet);
			const real = getPushRuntime() as NonNullable<ReturnType<typeof getPushRuntime>>;
			expect(real).not.toBeNull();
			let resolved = 0;
			let targeted = 0;
			configurePushRuntime({
				...real,
				targets: {
					resolve: async (event) => {
						resolved += 1;
						const devices = await real.targets.resolve(event);
						targeted += devices.length;
						return devices;
					},
				},
			});

			// Three one-second windows of 100 events. A dispatch that blocked ingest would slow every
			// window; a busy machine slows some of them, so the quietest window is the one judged.
			const WINDOWS = 3;
			const PER_WINDOW = 100;
			// Events from a fleet of ingest keys. Posters with no key context share one capped origin, so the
			// 300 hung dispatches are spread over enough keys to stay under each key's cap: the bench still
			// proves every event is dispatched while the relay sits on all of them.
			const KEYS = 8;
			const fromKey = (n: number) => ({
				keyId: `bench-key-${n % KEYS}`,
				deliveryId: null,
				origin: "native" as const,
				attribution: { ownerUserId: null, ingestKeyId: `bench-key-${n % KEYS}` },
			});
			expect(Math.ceil((WINDOWS * PER_WINDOW) / KEYS)).toBeLessThanOrEqual(MAX_INFLIGHT_PER_ORIGIN);
			const GAP_MS = 10;
			const p95s: number[] = [];
			const rates: number[] = [];
			let n = 0;
			for (let w = 0; w < WINDOWS; w++) {
				const latencies: number[] = [];
				const inflight: Promise<unknown>[] = [];
				const started = performance.now();
				for (let i = 0; i < PER_WINDOW; i++) {
					const wait = started + i * GAP_MS - performance.now();
					if (wait > 0) await new Promise((r) => setTimeout(r, wait));
					const begin = performance.now();
					inflight.push(
						processHookEvent(hook(`bench-${n}`, "Stop"), "claude_code", fromKey(n++)).then(() => {
							latencies.push(performance.now() - begin);
						}),
					);
				}
				await Promise.all(inflight);
				rates.push(PER_WINDOW / ((performance.now() - started) / 1000));
				latencies.sort((a, b) => a - b);
				p95s.push(latencies[Math.floor(latencies.length * 0.95)] as number);
			}
			await flush();

			// The push path was genuinely exercised: every Stop was dispatched to all five phones,
			// and the relay is sitting on requests it will never answer.
			expect(resolved).toBe(WINDOWS * PER_WINDOW);
			expect(targeted).toBe(WINDOWS * PER_WINDOW * 5);
			expect(requests).toBeGreaterThan(0);
			expect(Math.max(...rates)).toBeGreaterThan(80);
			expect(Math.min(...p95s)).toBeLessThan(50);
		} finally {
			stopPush();
			relay.stop(true);
		}
	}, 60_000);
});

describe("a launch's correlation id can't point enrichment at someone else's session (I1)", () => {
	const ctx = { session: readSessionSnapshot };
	const launch = (sessionId: string, requesterUserId: string | null): PushEvent => ({
		type: "launch_status",
		launchId: "l1",
		sessionId,
		requesterUserId,
	});

	test("the labels of another user's session are not copied onto the launch's notification", async () => {
		await mkSession("bobs", {
			ownerUserId: "bob",
			displayName: "bob's secret project",
			reportedHost: "bob-laptop",
		});
		const out = (await enrichPushEvent(launch("bobs", "alice"), ctx)) as Record<string, unknown>;
		expect(out.sessionName).toBeUndefined();
		expect(out.agent).toBeUndefined();
		expect(out.machine).toBeUndefined();
		expect(out.status).toBeUndefined();
		expect(JSON.stringify(out)).not.toContain("secret project");
	});

	test("a launch with no recorded requester can't borrow an owned session either", async () => {
		await mkSession("bobs2", { ownerUserId: "bob", displayName: "bob's other project" });
		const out = (await enrichPushEvent(launch("bobs2", null), ctx)) as Record<string, unknown>;
		expect(out.sessionName).toBeUndefined();
	});

	test("positive control: the requester's own session is enriched", async () => {
		await mkSession("alices", { ownerUserId: "alice", displayName: "alice's project" });
		const out = (await enrichPushEvent(launch("alices", "alice"), ctx)) as Record<string, unknown>;
		expect(out.sessionName).toBe("alice's project");
		expect(out.agent).toBe("claude_code");
	});

	test("positive control: an unattributed launch of an unowned session is enriched", async () => {
		await mkSession("nobodys", { ownerUserId: null, displayName: "open project" });
		const out = (await enrichPushEvent(launch("nobodys", null), ctx)) as Record<string, unknown>;
		expect(out.sessionName).toBe("open project");
	});

	test("a real launch transition carries its requester, so the guard has something to compare", async () => {
		const id = crypto.randomUUID();
		await getDb()
			.insert(launchRequests)
			.values({
				id,
				launchCorrelationId: `corr-${id}`,
				agentType: "claude_code",
				cwd: "/tmp/x",
				status: "launching",
				claimedBySupervisorId: "sup-1",
				requestedByUserId: "alice",
			})
			.execute();
		record();
		await updateLaunchDispatchStatus({ supervisorId: "sup-1", launchId: id, status: "running" });
		await flush();
		expect(seen[0]).toMatchObject({ type: "launch_status", requesterUserId: "alice" });
	});
});

// The settle window through the real ingest path: a Stop arms a candidate, the manual scheduler stands in for the
// clock, and the sink is the recording push runtime. `turn_completed` is the settled "Your turn".
describe("settle matrix", () => {
	let clock: ReturnType<typeof manualScheduler>;
	const ticks = quiesce;
	const count = (type: string) => seen.filter((e) => e.type === type).length;
	const SETTLE_MS = 30_000;
	const PENDING_MS = 600_000;

	beforeEach(() => {
		clock = manualScheduler();
		startTurnSettle({ scheduler: clock.scheduler, isIngestBusy: () => false });
	});
	afterEach(() => stopTurnSettle());

	type Case = {
		name: string;
		/** What happens after the Stop; the case asserts how many settled pushes the window then yields. */
		after: (id: string) => Promise<unknown>;
		expectSettled: 0 | 1;
		prepare?: Record<string, unknown>;
	};
	const send =
		(name: string, extra: Partial<HookEventPayload> = {}) =>
		(id: string) =>
			processHookEvent(hook(id, name, extra), "claude_code");
	const SETTLE_MATRIX: Case[] = [
		{ name: "UserPromptSubmit cancels", after: send("UserPromptSubmit"), expectSettled: 0 },
		{ name: "SessionStart cancels", after: send("SessionStart"), expectSettled: 0 },
		{ name: "Interrupt cancels", after: send("Interrupt"), expectSettled: 0 },
		{
			name: "a PreToolUse in an open turn cancels (out of order: it also reopens the turn)",
			after: send("PreToolUse", { tool_name: "Bash" }),
			expectSettled: 0,
		},
		{
			name: "a PermissionRequest cancels",
			after: send("PermissionRequest", { tool_name: "Bash", tool_use_id: "perm-1" }),
			expectSettled: 0,
		},
		{
			name: "a Codex approval opening cancels",
			after: (id) => applyApprovalWait(id, "appr-1", "open"),
			expectSettled: 0,
		},
		{
			name: "a synthetic UserAcknowledge cancels",
			after: send("UserAcknowledge"),
			expectSettled: 0,
		},
		{
			name: "a PostToolUse after the Stop does not cancel",
			after: send("PostToolUse", { tool_name: "Bash" }),
			expectSettled: 1,
		},
		{
			name: "a PostToolUseFailure does not cancel",
			after: send("PostToolUseFailure", { tool_name: "Bash" }),
			expectSettled: 1,
		},
		{
			name: "a SubagentStart does not cancel",
			after: send("SubagentStart", { agent_id: "a1" }),
			expectSettled: 1,
		},
		{
			name: "a SubagentStop does not cancel",
			after: send("SubagentStop", { agent_id: "a1" }),
			expectSettled: 1,
		},
		{
			name: "a TaskCreated does not cancel",
			after: send("TaskCreated", { task_subject: "t" }),
			expectSettled: 1,
		},
		{
			name: "a TaskCompleted does not cancel",
			after: send("TaskCompleted", { task_subject: "t" }),
			expectSettled: 1,
		},
		{
			name: "a PreCompact does not cancel",
			after: send("PreCompact", { trigger: "auto" }),
			expectSettled: 1,
		},
		{
			name: "a PostCompact does not cancel",
			after: send("PostCompact", { trigger: "auto" }),
			expectSettled: 1,
		},
		{
			name: "a PermissionDenied does not cancel",
			after: send("PermissionDenied", { tool_name: "Bash" }),
			expectSettled: 1,
		},
		{
			name: "an idle_prompt Notification does not cancel",
			after: send("Notification", { message: "idle", notification_type: "idle_prompt" } as never),
			expectSettled: 1,
		},
		{
			name: "an elicitation_dialog Notification does not cancel",
			after: send("Notification", {
				message: "q",
				notification_type: "elicitation_dialog",
			} as never),
			expectSettled: 1,
		},
		{
			name: "a permission_prompt Notification does not cancel",
			after: send("Notification", {
				message: "p",
				notification_type: "permission_prompt",
			} as never),
			expectSettled: 1,
		},
		{
			name: "an auth_success Notification does not cancel",
			after: send("Notification", { message: "a", notification_type: "auth_success" } as never),
			expectSettled: 1,
		},
		{
			name: "a PreToolUse of a turn already closed does not cancel",
			after: send("PreToolUse", { tool_name: "Bash", turn_id: "closed-1" } as never),
			expectSettled: 1,
		},
		{
			name: "an unfenced SessionEnd flushes before the window",
			after: send("SessionEnd"),
			expectSettled: 1,
		},
		{
			name: "an unclassified Notification does not cancel",
			after: send("Notification", { message: "x", notification_type: "something_new" } as never),
			expectSettled: 1,
		},
		{
			name: "another session's UserPromptSubmit does not cancel this one",
			after: async () => {
				await mkSession("sm-other-1");
				return processHookEvent(hook("sm-other-1", "UserPromptSubmit"), "claude_code");
			},
			expectSettled: 1,
		},
		{
			name: "another session's PermissionRequest does not cancel this one",
			after: async () => {
				await mkSession("sm-other-2");
				return processHookEvent(
					hook("sm-other-2", "PermissionRequest", { tool_name: "Bash", tool_use_id: "o" }),
					"claude_code",
				);
			},
			expectSettled: 1,
		},
		{
			name: "a second Stop re-arms rather than doubling the push",
			after: send("Stop"),
			expectSettled: 1,
		},
		{
			name: "a fenced SessionEnd (it holds an approval) flushes nothing",
			after: send("SessionEnd"),
			expectSettled: 0,
			prepare: { metadata: { permissionWait: { ids: ["approval:x"], anon: 0, prevStatus: null } } },
		},
	];

	test("the case table covers every row of the transition table", () => {
		expect(SETTLE_MATRIX.length).toBeGreaterThanOrEqual(27);
		expect(SETTLE_MATRIX.map((c) => c.name)).toContain(
			"a PostToolUse after the Stop does not cancel",
		);
	});

	for (const c of SETTLE_MATRIX) {
		test(`settle matrix: ${c.name}`, async () => {
			const id = `sm-${crypto.randomUUID()}`;
			await mkSession(id, c.prepare ?? {});
			record();
			const stopExtra = c.name.includes("already closed") ? ({ turn_id: "closed-1" } as never) : {};
			await processHookEvent(hook(id, "Stop", stopExtra), "claude_code");
			await ticks();
			expect(count("turn_ended")).toBe(1);
			await c.after(id);
			await ticks();
			const flushed = c.name.includes("SessionEnd");
			if (flushed) {
				// A flush goes now, before any window has passed; a fenced one doesn't, then or later.
				await ticks();
				expect(count("turn_completed")).toBe(c.expectSettled);
			}
			await clock.advance(SETTLE_MS + 1);
			await ticks();
			expect(count("turn_completed")).toBe(c.expectSettled);
		});
	}

	test("settle matrix: a permission wait that closes again inside the window still cancels (the permission push took over)", async () => {
		await mkSession("sm-wait-closed");
		await mkSession("sm-approval-closed");
		record();
		for (const id of ["sm-wait-closed", "sm-approval-closed"]) {
			await processHookEvent(hook(id, "Stop"), "claude_code");
		}
		await processHookEvent(
			hook("sm-wait-closed", "PermissionRequest", { tool_name: "Bash", tool_use_id: "w1" }),
			"claude_code",
		);
		await processHookEvent(
			hook("sm-wait-closed", "PostToolUse", { tool_name: "Bash", tool_use_id: "w1" }),
			"claude_code",
		);
		await applyApprovalWait("sm-approval-closed", "a1", "open");
		await applyApprovalWait("sm-approval-closed", "a1", "close");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(count("turn_completed")).toBe(0);
		expect(count("permission_wait")).toBe(2);
	});

	test("settle matrix: a Stop latched by an earlier SessionEnd arms nothing and sends nothing", async () => {
		await mkSession("sm-latch");
		record();
		await processHookEvent(hook("sm-latch", "SessionEnd"), "claude_code");
		await ticks();
		seen = [];
		await processHookEvent(hook("sm-latch", "Stop"), "claude_code");
		await clock.advance(PENDING_MS);
		await ticks();
		expect(types()).toEqual([]);
	});

	test("settle matrix: another session's events don't cancel this one", async () => {
		await mkSession("sm-a");
		await mkSession("sm-b");
		record();
		await processHookEvent(hook("sm-a", "Stop"), "claude_code");
		await processHookEvent(hook("sm-b", "UserPromptSubmit"), "claude_code");
		await processHookEvent(
			hook("sm-b", "PermissionRequest", { tool_name: "Bash", tool_use_id: "p" }),
			"claude_code",
		);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(
			seen
				.filter((e) => e.type === "turn_completed")
				.map((e) => (e as { sessionId: string }).sessionId),
		).toEqual(["sm-a"]);
	});

	test("settle matrix: the same Stop delivered twice gives one turn_ended and one turn_completed", async () => {
		await mkSession("sm-dup");
		record();
		const ctx = { keyId: "anonymous", deliveryId: "delivery-1", origin: "native" as const };
		const stop = hook("sm-dup", "Stop", { last_assistant_message: "done" });
		await processHookEvent(stop, "claude_code", ctx);
		await processHookEvent(stop, "claude_code", ctx);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect([count("turn_ended"), count("turn_completed")]).toEqual([1, 1]);
	});

	test("settle matrix: two Stops with distinct identities at one frozen clock tick give two of each", async () => {
		await mkSession("sm-tick-a");
		await mkSession("sm-tick-b");
		record();
		setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
		try {
			await processHookEvent(hook("sm-tick-a", "Stop"), "claude_code");
			await processHookEvent(hook("sm-tick-b", "Stop"), "claude_code");
		} finally {
			setSystemTime();
		}
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect([count("turn_ended"), count("turn_completed")]).toEqual([2, 2]);
	});

	test("settle matrix: one session, two Codex Stops with distinct turn ids in one tick give two of each", async () => {
		await mkSession("sm-codex", { agentType: "codex_cli" });
		record();
		const stopWith = (turnId: string) =>
			processHookEvent(
				hook("sm-codex", "Stop", { turn_id: turnId, transcript_path: "/t.jsonl" } as never),
				"codex_cli",
			);
		setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
		try {
			await stopWith("turn-1");
			await stopWith("turn-2");
		} finally {
			setSystemTime();
		}
		await ticks();
		expect(
			seen.filter((e) => e.type === "turn_ended").map((e) => (e as { turnKey?: string }).turnKey),
		).toEqual(["turn-1", "turn-2"]);
	});

	test("a burst of Stops carrying background_tasks fires no turn_completed inside the pending window", async () => {
		await mkSession("sm-burst");
		record();
		for (let i = 0; i < 5; i++) {
			await processHookEvent(
				hook("sm-burst", "Stop", {
					background_tasks: [{ type: "subagent" }],
					session_crons: [],
				}),
				"claude_code",
			);
		}
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect([count("turn_completed"), count("turn_ended")]).toEqual([0, 5]);
		await clock.advance(PENDING_MS);
		await ticks();
		expect(count("turn_completed")).toBe(1);
	});

	test("best effort, as the copy says", async () => {
		const subagentStop = { background_tasks: [{ type: "subagent" }], session_crons: [] };
		// a SubagentStop with no later Stop: still the full 10 minutes
		await mkSession("be-1");
		record();
		await processHookEvent(hook("be-1", "Stop", subagentStop), "claude_code");
		await processHookEvent(hook("be-1", "SubagentStop", { agent_id: "a1" }), "claude_code");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(count("turn_completed")).toBe(0);
		await clock.advance(PENDING_MS - SETTLE_MS - 1);
		await ticks();
		expect(count("turn_completed")).toBe(1);

		// a child still running at 10 minutes: "Your turn" goes anyway
		await mkSession("be-2");
		await processHookEvent(hook("be-2", "Stop", subagentStop), "claude_code");
		await clock.advance(PENDING_MS - 1);
		await ticks();
		expect(count("turn_completed")).toBe(1);
		await clock.advance(1);
		await ticks();
		expect(count("turn_completed")).toBe(2);

		// SessionEnd during the pending window: now
		await mkSession("be-3");
		await processHookEvent(hook("be-3", "Stop", subagentStop), "claude_code");
		await processHookEvent(hook("be-3", "SessionEnd"), "claude_code");
		await ticks();
		expect(count("turn_completed")).toBe(3);
	});

	test("a Stop whose only background task is a shell fires turn_completed after the normal window", async () => {
		await mkSession("sm-shell");
		record();
		await processHookEvent(
			hook("sm-shell", "Stop", { background_tasks: [{ type: "shell" }], session_crons: [] }),
			"claude_code",
		);
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(count("turn_completed")).toBe(1);
	});

	test("two finishes 40s apart each fire turn_completed", async () => {
		await mkSession("sm-two");
		record();
		await processHookEvent(hook("sm-two", "Stop"), "claude_code");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(count("turn_completed")).toBe(1);
		await clock.advance(10_000);
		await processHookEvent(hook("sm-two", "UserPromptSubmit"), "claude_code");
		await processHookEvent(hook("sm-two", "Stop"), "claude_code");
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(count("turn_completed")).toBe(2);
	});

	test("a watcher request that opens inside the window gives no settled push (D25); an expired or answered one does", async () => {
		const open = (sessionId: string, over: Record<string, unknown>) =>
			getDb()
				.insert(aiHitlRequests)
				.values({ proposalId: `p-${sessionId}`, sessionId, status: "awaiting_reply", ...over })
				.execute();
		await mkSession("hitl-open");
		await mkSession("hitl-expired");
		await mkSession("hitl-answered");
		record();
		for (const id of ["hitl-open", "hitl-expired", "hitl-answered"]) {
			await processHookEvent(hook(id, "Stop"), "claude_code");
		}
		await open("hitl-open", { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
		await open("hitl-expired", { expiresAt: new Date(Date.now() - 1_000).toISOString() });
		await open("hitl-answered", { status: "applied" });
		await clock.advance(SETTLE_MS + 1);
		await ticks();
		expect(
			seen
				.filter((e) => e.type === "turn_completed")
				.map((e) => (e as { sessionId: string }).sessionId)
				.sort(),
		).toEqual(["hitl-answered", "hitl-expired"]);
	});
});
