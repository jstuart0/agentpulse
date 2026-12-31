/**
 * The Live Activity publisher against fakes for everything outside it (the
 * relay-facing service, the activity table, the session reader, the device
 * rules), so each rule is driven directly: coalescing, the 75-second trace
 * cadence, every way an activity ends, and the eligibility check before a send.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Session, SessionEvent } from "../../../shared/types.js";
import {
	ACTIVITY_MAX_AGE_MS,
	BACKOFF_MS,
	BUCKET_MS,
	COMPLETED_DISMISSAL_SEC,
	LATE_UPDATE_MAX_WAIT_MS,
	LATE_UPDATE_QUIET_MS,
	LEGACY_RELAY_MS,
	LiveActivityPublisher,
	type LiveActivityRow,
	PUBLISHER_INTERVAL_MS,
	type SessionView,
} from "./live-activity-publisher.js";
import { PushService } from "./push-service.js";
import type { ActivityOutcome, ActivityUpdate } from "./push-service.js";
import type { EligibleDevice } from "./push-targets.js";
import type { LiveActivityRequest, RelayResult } from "./relay-client.js";
import type { PushDevice } from "./types.js";

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

type PublisherService = ConstructorParameters<typeof LiveActivityPublisher>[0]["service"];

const device = (id: string, userId: string): PushDevice => ({
	id,
	userId,
	platform: "ios",
	relayDeviceId: `relay-${id}`,
	ownerlessKeyId: null,
	sendTokenCiphertext: "stored",
	kid: "kid",
	publicKey: "AAAA",
	clientServerRef: "ref",
	prefs: {},
});

interface Sent {
	deviceId: string;
	update: ActivityUpdate;
}

class Harness {
	now = T0;
	bus = new EventEmitter();
	sent: Sent[] = [];
	ended: string[] = [];
	liveRows: LiveActivityRow[] = [];
	session: SessionView | null = {
		ownerUserId: "alice",
		status: "working",
		toolCount: 3,
		archived: false,
	};
	mode: "solo" | "team" = "team";
	devices = new Map<string, EligibleDevice>();
	outcome: (deviceId: string) => ActivityOutcome["status"] = () => "sent";
	retryAfterSec: number | null = null;
	rejectError: string | null = null;
	signalRevalidation: () => Promise<void> = async () => undefined;
	listCalls = 0;
	lookupCalls = 0;
	readOwnersError: Error | null = null;
	warnings: { message: string; fields?: Record<string, unknown> }[] = [];
	timers: { fn: () => void; due: number; cancelled: boolean }[] = [];
	watcherOpen = false;
	watcherLookup: (sessionId: string) => Promise<boolean> = async () => this.watcherOpen;
	publisher: LiveActivityPublisher;

	constructor(realService?: (clock: { now: () => number }) => PublisherService) {
		this.devices.set("phone", { device: device("phone", "alice"), role: "member" });
		this.publisher = new LiveActivityPublisher({
			readWatcherOpen: (id) => this.watcherLookup(id),
			service: realService?.({ now: () => this.now }) ?? {
				sendActivityUpdate: async (d, update) => {
					this.sent.push({ deviceId: d.id, update });
					const status = this.outcome(d.id);
					const base = { deviceId: d.id, slot: update.slot };
					if (status === "rejected") {
						return { ...base, status, httpStatus: 404, error: this.rejectError };
					}
					if (status === "budget_limited") {
						return { ...base, status, retryAfterSec: this.retryAfterSec };
					}
					return { ...base, status } as ActivityOutcome;
				},
			},
			store: {
				liveRows: async () => this.liveRows,
				endRow: async (deviceId, sessionId) => {
					this.ended.push(`${deviceId}|${sessionId}`);
				},
			},
			readSession: async () => this.session,
			eligibleDevices: async () => {
				this.listCalls += 1;
				return [...this.devices.values()];
			},
			eligibleDevice: async (id) => {
				this.lookupCalls += 1;
				return this.devices.get(id) ?? null;
			},
			readOwners: async (ids) => {
				if (this.readOwnersError) throw this.readOwnersError;
				return new Map(
					this.session ? ids.map((id) => [id, this.session?.ownerUserId ?? null]) : [],
				);
			},
			observeRevalidation: (observer) => {
				this.signalRevalidation = observer;
				return () => {
					this.signalRevalidation = async () => undefined;
				};
			},
			mode: async () => this.mode,
			bus: this.bus as never,
			clock: { now: () => this.now },
			schedule: (fn, ms) => {
				const timer = { fn, due: this.now + ms, cancelled: false };
				this.timers.push(timer);
				return () => {
					timer.cancelled = true;
				};
			},
			logger: {
				info: () => undefined,
				warn: (message, fields) => {
					this.warnings.push({ message, fields });
				},
			},
		});
	}

	row(deviceId = "phone", sessionId = "s1", slot = "slot-1"): LiveActivityRow {
		return { deviceId, sessionId, slot, generation: 1, startedAtMs: this.now };
	}

	/** A tool event for a followed session. */
	toolEvent(sessionId = "s1") {
		this.bus.emit("session_event", {
			sessionId,
			event: { eventType: "PostToolUse" } as SessionEvent,
		});
	}

	updated(over: Partial<Session> & { sessionId?: string } = {}, meta?: { late: true }) {
		if (this.session && "ownerUserId" in over) this.session.ownerUserId = over.ownerUserId ?? null;
		const session = {
			sessionId: "s1",
			operationalStatus: "working",
			ownerUserId: "alice",
			totalToolUses: 3,
			isArchived: false,
			...over,
		} as Session;
		if (meta) this.bus.emit("session_updated", session, meta);
		else this.bus.emit("session_updated", session);
	}

	/** Moves the clock on and runs the deferred timers that fell due. */
	async advance(ms: number) {
		this.now += ms;
		for (const timer of this.timers) {
			if (!timer.cancelled && timer.due <= this.now) {
				timer.cancelled = true;
				timer.fn();
			}
		}
		await this.settle();
	}

	get pendingTimers() {
		return this.timers.filter((t) => !t.cancelled).length;
	}

	/** Lets the fire-and-forget bus handlers finish. */
	async settle() {
		for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
	}

	events(kind?: "update" | "end") {
		return this.sent.filter((s) => (kind ? s.update.event === kind : true));
	}
}

let h: Harness;
beforeEach(() => {
	h = new Harness();
	h.publisher.start();
});

const state = (s: Sent) =>
	s.update.contentState as {
		status: string;
		statusSince: number;
		toolCount: number;
		trace: number[];
	};

describe("following", () => {
	test("sends the first state at once, in the closed contract shape", async () => {
		await h.publisher.follow(h.row());
		expect(h.sent).toHaveLength(1);
		const first = h.sent[0] as Sent;
		expect(first.update.event).toBe("update");
		expect(Object.keys(first.update.contentState).sort()).toEqual([
			"status",
			"statusSince",
			"toolCount",
			"trace",
		]);
		expect(state(first)).toMatchObject({ status: "working", toolCount: 3 });
		expect(state(first).trace).toHaveLength(24);
		expect(state(first).statusSince).toBe(Math.floor(T0 / 1000));
		expect(first.update.staleDate).toBeGreaterThan(Math.floor(T0 / 1000));
		expect(JSON.stringify(first.update.contentState).length).toBeLessThan(1024);
	});

	test("a session that doesn't exist ends the row and sends nothing", async () => {
		h.session = null;
		await h.publisher.follow(h.row());
		expect(h.sent).toEqual([]);
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("only followed sessions are tracked: events for others are ignored", async () => {
		h.toolEvent("other");
		await h.publisher.tick();
		expect(h.sent).toEqual([]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("unfollow ends the row and tells the phone to end the activity", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		await h.publisher.unfollow(h.row());
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.events("end")).toHaveLength(1);
		expect(h.publisher.watchedSessions).toBe(0);
	});
});

describe("status transitions", () => {
	test("a status change is sent immediately, with the new statusSince", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.now += 10_000;
		h.updated({ operationalStatus: "waiting" });
		await h.settle();
		expect(h.sent).toHaveLength(1);
		expect(state(h.sent[0] as Sent)).toMatchObject({
			status: "waiting",
			statusSince: Math.floor((T0 + 10_000) / 1000),
		});
	});

	test("an update that changes no status sends nothing by itself", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ operationalStatus: "working" });
		await h.settle();
		expect(h.sent).toEqual([]);
	});

	test("every followed device gets the transition, each judged on its own", async () => {
		h.devices.set("ipad", { device: device("ipad", "alice"), role: "member" });
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("ipad"));
		h.sent = [];
		h.updated({ operationalStatus: "error" });
		await h.settle();
		expect(h.sent.map((s) => s.deviceId).sort()).toEqual(["ipad", "phone"]);
	});
});

describe("trace cadence", () => {
	test("events inside a bucket are folded into one update, sent no sooner than 75 s after the last send", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		for (let i = 0; i < 5; i++) h.toolEvent();
		h.now += 30_000;
		await h.publisher.tick();
		expect(h.sent).toEqual([]); // too soon after the first state

		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(1);
		const body = state(h.sent[0] as Sent);
		expect(body.toolCount).toBe(8); // 3 + 5 tool events
		expect(body.trace.reduce((a, b) => a + b, 0)).toBe(5);

		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(1); // nothing happened since: nothing to send
	});

	test("the trace rolls forward a bucket at a time, oldest first", async () => {
		await h.publisher.follow(h.row());
		h.toolEvent();
		h.now += BUCKET_MS * 2;
		h.toolEvent();
		h.toolEvent();
		h.sent = [];
		await h.publisher.tick();
		const { trace } = state(h.sent[0] as Sent);
		expect(trace.slice(-3).join(",")).toBe("1,0,2");
	});

	test("a trace older than the window is all zeros", async () => {
		await h.publisher.follow(h.row());
		h.toolEvent();
		h.now += BUCKET_MS * 40;
		h.toolEvent();
		h.sent = [];
		await h.publisher.tick();
		const { trace } = state(h.sent[0] as Sent);
		expect(trace.reduce((a, b) => a + b, 0)).toBe(1);
		expect(trace[23]).toBe(1);
	});

	test("counts are clamped to the contract maximum", async () => {
		await h.publisher.follow(h.row());
		for (let i = 0; i < 10_050; i++) h.toolEvent();
		h.now += BUCKET_MS;
		h.sent = [];
		await h.publisher.tick();
		expect(Math.max(...state(h.sent[0] as Sent).trace)).toBe(9999);
	});

	test("a relay budget refusal holds trace updates back, then they resume", async () => {
		await h.publisher.follow(h.row());
		h.toolEvent();
		h.now += BUCKET_MS;
		h.outcome = () => "budget_limited";
		h.retryAfterSec = 120;
		h.sent = [];
		await h.publisher.tick();
		expect(h.sent).toHaveLength(1);

		h.now += 60_000; // inside the relay's retry-after
		await h.publisher.tick();
		expect(h.sent).toHaveLength(1);

		h.outcome = () => "sent";
		h.now += 61_000;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(2);

		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(3);
	});

	test("a refusal with no hint backs off for a fixed time", async () => {
		await h.publisher.follow(h.row());
		h.toolEvent();
		h.now += BUCKET_MS;
		h.outcome = () => "rate_limited";
		h.sent = [];
		await h.publisher.tick();
		h.now += BACKOFF_MS - 1_000;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(1);
		h.now += 2_000;
		await h.publisher.tick();
		expect(h.sent).toHaveLength(2);
	});
});

describe("late (replayed) reports", () => {
	test("a late event does not fill the trace or the tool count; a live one does", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		for (let i = 0; i < 5; i++) {
			h.bus.emit("session_event", {
				sessionId: "s1",
				event: { eventType: "PostToolUse" } as SessionEvent,
				late: true,
			});
		}
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent, "five late events: nothing to send").toEqual([]);

		for (let i = 0; i < 5; i++) h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent, "positive control: the same five live do send").toHaveLength(1);
	});

	test("late updates are held and settle into one refresh with the latest state after 2 s of quiet", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ operationalStatus: "waiting" }, { late: true });
		await h.advance(LATE_UPDATE_QUIET_MS - 500);
		h.updated({ operationalStatus: "error" }, { late: true });
		await h.advance(LATE_UPDATE_QUIET_MS - 500);
		h.updated({ operationalStatus: "waiting" }, { late: true });
		await h.settle();
		expect(h.sent, "nothing goes out while updates keep arriving").toEqual([]);
		expect(h.pendingTimers).toBe(1);

		await h.advance(LATE_UPDATE_QUIET_MS);
		expect(h.sent).toHaveLength(1);
		expect(state(h.sent[0] as Sent).status).toBe("waiting");
	});

	test("a steady trickle of late updates still refreshes no later than 10 s after the first", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		// An update every 1.5 s never leaves 2 s of quiet.
		let elapsed = 0;
		h.updated({ operationalStatus: "waiting" }, { late: true });
		while (h.sent.length === 0 && elapsed < LATE_UPDATE_MAX_WAIT_MS + 3_000) {
			await h.advance(1_500);
			elapsed += 1_500;
			if (h.sent.length === 0) h.updated({ operationalStatus: "error" }, { late: true });
		}
		expect(h.sent).toHaveLength(1);
		expect(elapsed, "fired within the maximum wait (at the next 1.5 s step)").toBeLessThanOrEqual(
			LATE_UPDATE_MAX_WAIT_MS + 1_500,
		);
		expect(elapsed).toBeGreaterThan(LATE_UPDATE_QUIET_MS);
	});

	test("a replayed terminal state still ends the activity, once, after the quiet period", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ operationalStatus: "completed" }, { late: true });
		await h.settle();
		expect(h.events("end")).toEqual([]);
		await h.advance(LATE_UPDATE_QUIET_MS);
		expect(h.events("end")).toHaveLength(1);
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("a live update supersedes a late one still waiting", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ operationalStatus: "error" }, { late: true });
		h.updated({ operationalStatus: "waiting" });
		await h.settle();
		expect(h.sent).toHaveLength(1);
		expect(state(h.sent[0] as Sent).status).toBe("waiting");
		expect(h.pendingTimers).toBe(0);
		await h.advance(LATE_UPDATE_QUIET_MS * 2);
		expect(h.sent, "the stale late state never goes out").toHaveLength(1);
	});

	test("stop cancels a pending late update", async () => {
		await h.publisher.follow(h.row());
		h.updated({ operationalStatus: "error" }, { late: true });
		h.publisher.stop();
		expect(h.pendingTimers).toBe(0);
	});
});

describe("the ways an activity ends", () => {
	test("completed: ends with a 15 minute dismissal and stops tracking", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ operationalStatus: "completed" });
		await h.settle();
		const [end] = h.events("end");
		expect(end?.update.dismissalDate).toBe(Math.floor(T0 / 1000) + COMPLETED_DISMISSAL_SEC);
		expect(state(end as Sent).status).toBe("completed");
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("archived: ends at once", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ isArchived: true, operationalStatus: "completed" });
		await h.settle();
		const [end] = h.events("end");
		expect(end?.update.dismissalDate).toBe(Math.floor(T0 / 1000));
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("gone:activity from the relay closes the row", async () => {
		await h.publisher.follow(h.row());
		h.toolEvent();
		h.now += BUCKET_MS;
		h.outcome = () => "activity_gone";
		h.ended = [];
		await h.publisher.tick();
		expect(h.ended).toEqual(["phone|s1"]);
		h.outcome = () => "sent";
		h.sent = [];
		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toEqual([]);
	});

	test("8 hours: ends the activity", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.now += ACTIVITY_MAX_AGE_MS;
		await h.publisher.tick();
		expect(h.events("end")).toHaveLength(1);
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("a device whose key was revoked: the row is closed and nothing can be sent", async () => {
		await h.publisher.follow(h.row());
		h.devices.delete("phone");
		h.sent = [];
		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toEqual([]);
		expect(h.ended).toEqual(["phone|s1"]);
		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		expect(h.sent).toEqual([]);
	});

	test("an ownership handover ends the activity of the device that lost access, and tells it nothing about the session", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ ownerUserId: "bob" });
		await h.settle();
		const [end] = h.events("end");
		expect(end?.deviceId).toBe("phone");
		expect(state(end as Sent)).toMatchObject({ status: "completed", toolCount: 0 });
		expect(state(end as Sent).trace.every((n) => n === 0)).toBe(true);
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("a handover keeps the activity of a device that can still read the session", async () => {
		h.devices.set("admin-phone", { device: device("admin-phone", "root"), role: "admin" });
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("admin-phone"));
		h.sent = [];
		h.updated({ ownerUserId: "bob" });
		await h.settle();
		expect(h.events("end").map((s) => s.deviceId)).toEqual(["phone"]);
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(1);
	});

	test("a handover in solo mode changes nothing: everyone reads everything", async () => {
		h.mode = "solo";
		await h.publisher.follow(h.row());
		h.sent = [];
		h.updated({ ownerUserId: "bob" });
		await h.settle();
		expect(h.events("end")).toEqual([]);
		expect(h.ended).toEqual([]);
	});
});

describe("eligibility is judged on every send", () => {
	test("a status change does not reach a device that is no longer eligible", async () => {
		h.devices.set("ipad", { device: device("ipad", "alice"), role: "member" });
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("ipad"));
		h.devices.delete("ipad");
		h.sent = [];
		h.updated({ operationalStatus: "waiting" });
		await h.settle();
		expect(h.sent.map((s) => s.deviceId)).toEqual(["phone"]);
		expect(h.ended).toEqual(["ipad|s1"]);
	});

	test("following a session the device's user cannot read closes the row without a send", async () => {
		h.session = { ownerUserId: "bob", status: "working", toolCount: 0, archived: false };
		await h.publisher.follow(h.row());
		expect(h.events("update")).toEqual([]);
		expect(h.ended).toEqual(["phone|s1"]);
	});
});

describe("start and stop", () => {
	test("after a restart, rows still marked live are picked up and finished sessions are closed", async () => {
		const fresh = new Harness();
		fresh.liveRows = [fresh.row("phone", "s1"), fresh.row("phone", "s2")];
		fresh.session = { ownerUserId: "alice", status: "working", toolCount: 0, archived: false };
		fresh.publisher.start();
		await fresh.settle();
		expect(fresh.publisher.watchedSessions).toBe(2);

		const done = new Harness();
		done.liveRows = [done.row("phone", "gone")];
		done.session = { ownerUserId: "alice", status: "completed", toolCount: 0, archived: false };
		done.publisher.start();
		await done.settle();
		expect(done.publisher.watchedSessions).toBe(0);
		expect(done.ended).toEqual(["phone|gone"]);
		fresh.publisher.stop();
		done.publisher.stop();
	});

	test("stop unsubscribes: events after it do nothing", async () => {
		await h.publisher.follow(h.row());
		h.publisher.stop();
		expect(h.bus.listenerCount("session_event")).toBe(0);
		expect(h.bus.listenerCount("session_updated")).toBe(0);
	});

	test("start is idempotent: one subscription however often it is called", () => {
		h.publisher.start();
		h.publisher.start();
		expect(h.bus.listenerCount("session_event")).toBe(1);
	});
});

describe("a handover that no session update announces", () => {
	test("handing over an idle session ends the old owner's activity with a neutral end within one tick", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		(h.session as SessionView).ownerUserId = "bob"; // changeSessionOwner emits no session_updated
		await h.publisher.tick();
		const [end] = h.events("end");
		expect(end?.deviceId).toBe("phone");
		expect(state(end as Sent)).toMatchObject({ status: "completed", toolCount: 0 });
		expect(state(end as Sent).trace.every((n) => n === 0)).toBe(true);
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("the revalidation signal acts at once, without waiting for a tick", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		(h.session as SessionView).ownerUserId = "bob";
		await h.signalRevalidation();
		expect(h.events("end")).toHaveLength(1);
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("a signal for many followed sessions reads the eligible devices once, not once per row", async () => {
		for (const id of ["s1", "s2", "s3"]) {
			h.devices.set(`phone-${id}`, { device: device(`phone-${id}`, "alice"), role: "member" });
			await h.publisher.follow(h.row(`phone-${id}`, id, `slot-${id}`));
		}
		h.listCalls = 0;
		h.lookupCalls = 0;
		await h.signalRevalidation();
		expect(h.listCalls).toBe(1);
		expect(h.lookupCalls).toBe(0);
	});

	test("the batched signal judges each row on its own device", async () => {
		h.devices.set("tablet", { device: device("tablet", "alice"), role: "member" });
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("tablet", "s1", "slot-t"));
		h.sent = [];
		h.devices.delete("tablet"); // revoked: nothing can be sent to it, the row is only closed
		await h.signalRevalidation();
		expect(h.sent).toEqual([]);
		expect(h.ended).toEqual(["tablet|s1"]);
		(h.session as SessionView).ownerUserId = "bob"; // control: the same pass ends a device that lost read access
		await h.signalRevalidation();
		expect(h.events("end").map((s) => s.deviceId)).toEqual(["phone"]);
		expect(h.ended).toEqual(["tablet|s1", "phone|s1"]);
	});

	test("a failing signal is logged, not swallowed, and does not throw", async () => {
		await h.publisher.follow(h.row());
		h.readOwnersError = new Error("db down");
		await h.signalRevalidation();
		expect(h.warnings.map((w) => w.message)).toEqual(["live activity revalidation failed"]);
		expect(h.warnings[0]?.fields).toEqual({ error: "Error" });
		expect(h.ended).toEqual([]);
	});

	test("an owner who is unchanged keeps the activity through a tick and a signal", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		await h.publisher.tick();
		await h.signalRevalidation();
		expect(h.events("end")).toEqual([]);
		expect(h.ended).toEqual([]);
	});

	test("a session deleted meanwhile ends its activities", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		h.session = null;
		await h.publisher.tick();
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("stop unsubscribes from the signal", async () => {
		await h.publisher.follow(h.row());
		h.publisher.stop();
		(h.session as SessionView).ownerUserId = "bob";
		h.sent = [];
		await h.signalRevalidation();
		expect(h.sent).toEqual([]);
	});

	test("unfollowing a session whose owner changed sends a neutral end, not the real state", async () => {
		h.session = { ownerUserId: "alice", status: "working", toolCount: 42, archived: false };
		await h.publisher.follow(h.row());
		h.sent = [];
		(h.session as SessionView).ownerUserId = "bob";
		await h.publisher.unfollow(h.row());
		const [end] = h.events("end");
		expect(state(end as Sent).toolCount).toBe(0);
	});

	test("unfollowing one's own session still sends the real state", async () => {
		await h.publisher.follow(h.row());
		h.sent = [];
		await h.publisher.unfollow(h.row());
		expect(state(h.events("end")[0] as Sent).toolCount).toBe(3);
	});
});

describe("a relay that says the activity is not there", () => {
	const flushOnce = async () => {
		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
	};

	test("two refusals in a row finish the row; one does not", async () => {
		await h.publisher.follow(h.row());
		h.outcome = () => "rejected";
		h.rejectError = "unknown_slot";
		await flushOnce();
		expect(h.ended).toEqual([]);
		await flushOnce();
		expect(h.ended).toEqual(["phone|s1"]);
		expect(h.publisher.watchedSessions).toBe(0);
	});

	test("stale_generation counts the same", async () => {
		await h.publisher.follow(h.row());
		h.outcome = () => "rejected";
		h.rejectError = "stale_generation";
		await flushOnce();
		await flushOnce();
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("a success in between resets the count", async () => {
		await h.publisher.follow(h.row());
		h.rejectError = "unknown_slot";
		h.outcome = () => "rejected";
		await flushOnce();
		h.outcome = () => "sent";
		await flushOnce();
		h.outcome = () => "rejected";
		await flushOnce();
		expect(h.ended).toEqual([]);
	});

	test("following with a new slot starts the count again", async () => {
		await h.publisher.follow(h.row("phone", "s1", "slot-1"));
		h.outcome = () => "rejected";
		h.rejectError = "unknown_slot";
		await flushOnce(); // one refusal of slot-1
		h.outcome = () => "budget_limited"; // neither a refusal-as-gone nor a success: leaves the count alone
		await h.publisher.follow(h.row("phone", "s1", "slot-2"));
		h.outcome = () => "rejected";
		await flushOnce(); // the first refusal of slot-2
		expect(h.ended).toEqual([]);
		await flushOnce();
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("following again with the same slot keeps the count", async () => {
		await h.publisher.follow(h.row("phone", "s1", "slot-1"));
		h.outcome = () => "rejected";
		h.rejectError = "unknown_slot";
		await flushOnce();
		h.outcome = () => "budget_limited";
		await h.publisher.follow(h.row("phone", "s1", "slot-1"));
		h.outcome = () => "rejected";
		await flushOnce();
		expect(h.ended).toEqual(["phone|s1"]);
	});

	test("other refusals never finish the row", async () => {
		await h.publisher.follow(h.row());
		h.outcome = () => "rejected";
		h.rejectError = "payload_too_large";
		for (let i = 0; i < 4; i++) await flushOnce();
		expect(h.ended).toEqual([]);
	});
});

// ── the `attention` key, through the real PushService ──────────────────────────

/** A relay that records every Live Activity post and answers from a script. */
class FakeRelay {
	posts: Array<{ token: string; request: LiveActivityRequest }> = [];
	script: (token: string, request: LiveActivityRequest) => RelayResult = () => ({
		kind: "accepted",
		pushId: null,
	});
	/** Refuses any state that carries `attention`, as a relay that predates the key does. */
	refuseKey = false;

	poster = {
		postAlert: async (): Promise<RelayResult> => ({ kind: "accepted", pushId: null }),
		postLiveActivity: async (token: string, request: LiveActivityRequest): Promise<RelayResult> => {
			this.posts.push({ token, request });
			if (this.refuseKey && "attention" in request.contentState) {
				return { kind: "rejected", status: 400, error: "invalid_content_state" };
			}
			return this.script(token, request);
		},
	};

	states() {
		return this.posts.map((p) => p.request.contentState as Record<string, unknown>);
	}
	keyed() {
		return this.states().map((s) => ("attention" in s ? s.attention : null));
	}
}

function realHarness() {
	const relay = new FakeRelay();
	let service: PushService | null = null;
	const harness = new Harness((clock) => {
		service = new PushService({
			relay: relay.poster,
			revocations: {
				tokenRejected: () => undefined,
				deviceGone: () => undefined,
				activityGone: () => undefined,
			},
			readSendToken: (stored: string) => stored,
			clock,
			logger: { info: () => undefined, warn: () => undefined },
		} as never);
		return service;
	});
	harness.publisher.start();
	return { h: harness, relay, service: service as unknown as PushService };
}

const turnEnded = new Date(T0 - 60_000).toISOString();
const WAITING_PERMISSION = {
	operationalStatus: "waiting",
	status: "active",
	isWorking: true,
	metadata: { permissionWait: { ids: ["t1"], anon: 0, prevStatus: null } },
} as unknown as Partial<Session>;
const WAITING_TURN = {
	operationalStatus: "waiting",
	status: "active",
	isWorking: false,
	metadata: {},
	lastAgentTurnCompletedAt: turnEnded,
	lastUserAcknowledgedAt: null,
} as unknown as Partial<Session>;
const WORKING = {
	operationalStatus: "working",
	status: "active",
	isWorking: true,
	metadata: {},
} as unknown as Partial<Session>;

/** Follows a waiting-for-permission session, so the first state carries `attention: "blocked"`. */
const WAITING_VIEW: SessionView = {
	ownerUserId: "alice",
	status: "waiting",
	toolCount: 3,
	archived: false,
	attention: "blocked",
	watcherOpen: false,
};

describe("attention on the Live Activity state", () => {
	test("attention: a permission wait sends blocked, a turn sends yourTurn, working sends no key", async () => {
		const { h, relay } = realHarness();
		await h.publisher.follow(h.row());
		expect(relay.keyed()).toEqual([null]);

		h.updated(WAITING_PERMISSION);
		await h.settle();
		h.updated(WORKING);
		await h.settle();
		h.updated(WAITING_TURN);
		await h.settle();
		expect(relay.states().map((s) => s.status)).toEqual([
			"working",
			"waiting",
			"working",
			"waiting",
		]);
		expect(relay.keyed()).toEqual([null, "blocked", null, "yourTurn"]);
		expect(Object.keys(relay.states()[2] as object).sort()).toEqual([
			"status",
			"statusSince",
			"toolCount",
			"trace",
		]);
	});

	test("attention: an open request, then an ordinary frame, stays blocked; a decline frame goes back to yourTurn", async () => {
		const { h, relay } = realHarness();
		h.session = { ...WAITING_VIEW, attention: "yourTurn" };
		await h.publisher.follow(h.row());
		expect(relay.keyed()).toEqual(["yourTurn"]);

		h.watcherOpen = true;
		h.updated(WAITING_TURN); // the request opened: an ordinary frame, no status change
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn", "blocked"]);

		h.updated(WAITING_TURN); // another ordinary frame while it is still open
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn", "blocked"]);

		h.watcherOpen = false; // declined
		h.updated(WAITING_TURN);
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn", "blocked", "yourTurn"]);
	});

	test("attention: a lookup that fails keeps what was known, and a frame whose lookup is overtaken sends nothing", async () => {
		const { h, relay } = realHarness();
		h.session = { ...WAITING_VIEW, attention: "yourTurn" };
		await h.publisher.follow(h.row());
		const older: { resolve: (open: boolean) => void } = { resolve: () => undefined };
		const newer: { resolve: (open: boolean) => void } = { resolve: () => undefined };
		const pending = [older, newer];
		h.watcherLookup = () =>
			new Promise<boolean>((resolve) => {
				(pending.shift() as typeof older).resolve = resolve;
			});
		h.updated(WAITING_TURN); // the older update
		h.updated(WAITING_TURN); // the newer update
		await h.settle();
		newer.resolve(false); // the newer lookup answers first: nothing changed, nothing to send
		await h.settle();
		older.resolve(true); // the older answers last, with a state the newer already replaced
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn"]);
	});

	test("attention: two updates whose lookups resolve in reverse order leave the newer state", async () => {
		const { h, relay } = realHarness();
		h.session = { ...WAITING_VIEW, attention: "yourTurn" };
		await h.publisher.follow(h.row());
		const resolvers: Array<(open: boolean) => void> = [];
		h.watcherLookup = () => new Promise<boolean>((resolve) => resolvers.push(resolve));
		h.updated(WAITING_TURN); // older: will learn the request is open
		h.updated(WAITING_TURN); // newer: will learn it was declined already
		await h.settle();
		resolvers[1]?.(true); // the newer is the one that sees an open request (it started later)
		await h.settle();
		resolvers[0]?.(false); // the older resolves afterwards, with a stale answer
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn", "blocked"]);
		// Nor does the stale answer linger in the tracker: the next trace update still says blocked.
		h.toolEvent();
		h.now += BUCKET_MS;
		await h.publisher.tick();
		await h.settle();
		expect(relay.keyed()).toEqual(["yourTurn", "blocked", "blocked"]);
	});

	test("attention: a lookup that throws leaves the earlier answer in place", async () => {
		const { h, relay } = realHarness();
		h.session = { ...WAITING_VIEW, attention: "blocked", watcherOpen: true };
		await h.publisher.follow(h.row());
		h.watcherLookup = async () => {
			throw new Error("db down");
		};
		h.updated(WAITING_PERMISSION);
		await h.settle();
		expect(relay.keyed()).toEqual(["blocked"]);
		expect(h.warnings.some((w) => w.message === "live activity watcher lookup failed")).toBe(true);
	});
});

describe("attention fallback when a relay refuses the key (D13)", () => {
	const tick = async (h: Harness, ms: number) => {
		h.now += ms;
		await h.publisher.tick();
		await h.settle();
	};

	test("attention: a refusal in settleAll keeps dirty; one keyless send comes at the first tick 15 s later, despite the 75 s floor", async () => {
		const { h, relay } = realHarness();
		relay.refuseKey = true;
		h.session = WAITING_VIEW;
		await h.publisher.follow(h.row());
		expect(relay.keyed()).toEqual(["blocked"]);

		await tick(h, PUBLISHER_INTERVAL_MS - 1_000); // not yet due
		expect(relay.posts).toHaveLength(1);
		await tick(h, 1_000);
		expect(relay.posts).toHaveLength(2);
		expect(relay.keyed()).toEqual(["blocked", null]);
		expect(h.now - T0).toBeLessThan(BUCKET_MS);

		// Done: nothing further, and the floor applies again (the retry's bypass was cleared when it sent).
		h.toolEvent();
		await tick(h, 15_000);
		expect(relay.posts).toHaveLength(2);
		await tick(h, BUCKET_MS);
		expect(relay.posts).toHaveLength(3);
	});

	test("attention: the same refusal from flushTrace has no second send in that tick, and retries at the next", async () => {
		const { h, relay } = realHarness();
		h.session = WAITING_VIEW;
		await h.publisher.follow(h.row());
		expect(relay.keyed()).toEqual(["blocked"]);
		relay.refuseKey = true;
		h.toolEvent();
		await tick(h, BUCKET_MS);
		expect(relay.keyed()).toEqual(["blocked", "blocked"]);
		expect(relay.posts).toHaveLength(2); // refused, and no keyless send in the same tick
		await tick(h, PUBLISHER_INTERVAL_MS);
		expect(relay.keyed()).toEqual(["blocked", "blocked", null]);
		// The relay stays legacy for the hour: later states go out keyless without being refused first.
		h.updated(WAITING_TURN);
		await h.settle();
		h.updated(WORKING);
		await h.settle();
		h.updated(WAITING_PERMISSION);
		await h.settle();
		expect(relay.keyed().slice(3)).toEqual([null, null, null]);
		await tick(h, LEGACY_RELAY_MS + 1_000);
		h.updated(WAITING_TURN);
		await h.settle();
		expect(relay.keyed().at(-1)).toBe("yourTurn");
	});

	test("attention: with the relay bucket exhausted the retry waits out the hold, then sends the latest state; a hold shorter than the floor ends at the next tick", async () => {
		const { h, relay, service } = realHarness();
		relay.refuseKey = true;
		h.session = WAITING_VIEW;
		const phone = (h.devices.get("phone") as { device: PushDevice }).device;
		await h.publisher.follow(h.row());
		expect(relay.posts).toHaveLength(1);
		h.toolEvent();
		h.toolEvent();
		await tick(h, PUBLISHER_INTERVAL_MS - 1_000);
		// Spend the device's relay budget with other activities, just before the retry is due.
		for (let i = 0; i < 12; i++) {
			await service.sendActivityUpdate(phone, {
				slot: `other-${i}`,
				generation: 1,
				event: "update",
				contentState: { status: "working" },
			});
		}
		const before = relay.posts.length;
		await tick(h, 1_000); // retry due, bucket empty: rate limited, so held
		expect(relay.posts).toHaveLength(before);
		await tick(h, PUBLISHER_INTERVAL_MS); // 15 s into a 30 s hold
		expect(relay.posts).toHaveLength(before);
		await tick(h, PUBLISHER_INTERVAL_MS); // the hold is over, and the 75 s floor is not
		expect(relay.posts).toHaveLength(before + 1);
		const last = relay.states().at(-1) as { toolCount: number } & Record<string, unknown>;
		expect("attention" in last).toBe(false);
		expect(last.toolCount).toBe(5); // the latest state, two tool events in
		expect(h.now - T0).toBeLessThan(BUCKET_MS);
	});

	test("attention: an end drops a pending retry", async () => {
		const { h, relay } = realHarness();
		relay.refuseKey = true;
		h.session = WAITING_VIEW;
		await h.publisher.follow(h.row());
		h.updated({ operationalStatus: "completed" } as Partial<Session>);
		await h.settle();
		const ends = relay.posts.filter((p) => p.request.event === "end");
		expect(ends).toHaveLength(1);
		expect("attention" in (ends[0]?.request.contentState ?? {})).toBe(false);
		const count = relay.posts.length;
		await tick(h, PUBLISHER_INTERVAL_MS * 2);
		expect(relay.posts).toHaveLength(count);
	});

	test("attention: two devices both get the keyless state", async () => {
		const { h, relay } = realHarness();
		relay.refuseKey = true;
		h.devices.set("ipad", { device: device("ipad", "alice"), role: "member" });
		h.devices.set("ipad", {
			device: { ...device("ipad", "alice"), sendTokenCiphertext: "ipad-token" },
			role: "member",
		});
		h.session = WAITING_VIEW;
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("ipad", "s1", "slot-2"));
		await tick(h, PUBLISHER_INTERVAL_MS);
		const keyless = relay.posts.filter((p) => !("attention" in p.request.contentState));
		expect(new Set(keyless.map((p) => p.token))).toEqual(new Set(["stored", "ipad-token"]));
	});

	test("attention: invalid_content_state without the key, and a rate limit, never set legacy", async () => {
		const { h, relay } = realHarness();
		relay.script = () => ({ kind: "rejected", status: 400, error: "invalid_content_state" });
		await h.publisher.follow(h.row()); // working: no key to blame
		relay.script = () => ({ kind: "budget", budget: "activity", retryAfterSec: 1 });
		h.updated(WAITING_PERMISSION);
		await h.settle();
		expect(relay.keyed()).toEqual([null, "blocked"]); // refused for the budget, key still sent
		relay.script = () => ({ kind: "accepted", pushId: null });
		await tick(h, 5_000);
		h.updated(WORKING);
		await h.settle();
		h.updated(WAITING_TURN);
		await h.settle();
		expect(relay.keyed().at(-1)).toBe("yourTurn");
	});

	test("attention: mixed outcomes keep the bypass until a pass reaches every eligible device", async () => {
		const { h, relay } = realHarness();
		h.devices.set("ipad", {
			device: { ...device("ipad", "alice"), sendTokenCiphertext: "ipad-token" },
			role: "member",
		});
		relay.refuseKey = true;
		await h.publisher.follow(h.row("phone"));
		await h.publisher.follow(h.row("ipad", "s1", "slot-2"));
		h.updated(WAITING_PERMISSION); // the phone is refused the key; the ipad is then sent keyless at once
		await h.settle();
		relay.posts.length = 0;
		// Retry tick: the phone is sent; the ipad is over budget for 20 s (shorter than the floor).
		relay.script = (token) =>
			token === "ipad-token"
				? { kind: "budget", budget: "activity", retryAfterSec: 20 }
				: { kind: "accepted", pushId: null };
		await tick(h, PUBLISHER_INTERVAL_MS);
		expect(relay.posts.map((p) => p.token).sort()).toEqual(["ipad-token", "stored"]);
		relay.posts.length = 0;
		await tick(h, PUBLISHER_INTERVAL_MS); // 15 s into the 20 s hold
		expect(relay.posts).toHaveLength(0);
		relay.script = () => ({ kind: "accepted", pushId: null });
		await tick(h, PUBLISHER_INTERVAL_MS); // past the hold: both devices again, keyless
		expect(relay.posts.map((p) => p.token).sort()).toEqual(["ipad-token", "stored"]);
		expect(relay.posts.every((p) => !("attention" in p.request.contentState))).toBe(true);
		relay.posts.length = 0;
		h.toolEvent();
		await tick(h, PUBLISHER_INTERVAL_MS); // complete: the floor applies again
		expect(relay.posts).toHaveLength(0);
	});

	test("attention: a sent device alongside a skipped one, and alongside a permanently rejected one, completes the retry", async () => {
		for (const other of ["skipped", "rejected"] as const) {
			const { h, relay } = realHarness();
			h.devices.set("ipad", {
				device: { ...device("ipad", "alice"), sendTokenCiphertext: "ipad-token" },
				role: "member",
			});
			relay.refuseKey = true;
			await h.publisher.follow(h.row("phone"));
			await h.publisher.follow(h.row("ipad", "s1", "slot-2"));
			h.updated(WAITING_PERMISSION);
			await h.settle();
			relay.posts.length = 0;
			if (other === "skipped") {
				(h.devices.get("ipad") as { device: PushDevice }).device.sendTokenCiphertext = "";
			} else {
				relay.script = (token) =>
					token === "ipad-token"
						? { kind: "rejected", status: 400, error: "bad_request" }
						: { kind: "accepted", pushId: null };
			}
			await tick(h, PUBLISHER_INTERVAL_MS); // the retry: phone sent, ipad terminal
			expect(relay.posts.some((p) => p.token === "stored")).toBe(true);
			relay.posts.length = 0;
			h.toolEvent();
			await tick(h, PUBLISHER_INTERVAL_MS); // not retried again: the floor applies
			expect({ other, posts: relay.posts.length }).toEqual({ other, posts: 0 });
		}
	});
});
