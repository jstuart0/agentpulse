import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../__test_db.js";
import { getDb } from "../../../db/client.js";
import { sessions, users } from "../../../db/schema/index.js";

const { initializeDatabase } = await import("../../../db/client.js");
const A = await import("../../../test-utils/analysis-harness.js");
const { H } = A;
const store = await import("./runs-store.js");
const consent = await import("./consent.js");
const { stopAnalysisWorker, _setAnalysisWorkerHooksForTest } = await import("./worker.js");
const { setMode } = await import("../../instance-mode.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");
const T = await import("../../../test-utils/team-fixtures.js");
const { runInOwnTurn } = await import("../../../util/own-turn.js");
const { toDbTimestamp } = await import("../../util/db-time.js");

let stub: ReturnType<typeof H.startStub>;
let restoreAuth = () => {};
beforeAll(async () => {
	await initializeDatabase();
	stub = H.startStub();
});
afterAll(async () => {
	await stub.stop();
});
beforeEach(async () => {
	await resetIdentityState();
	await A.resetAnalysisWorld(stub);
	await A.enableAnalysis();
	await H.seedProvider(stub);
	restoreAuth = A.withAuthOff();
});
afterEach(async () => {
	restoreAuth();
	await stopAnalysisWorker(50);
	stub.releaseGates();
	await A.resetAnalysisWorld(stub);
	await resetIdentityState();
});

const script = (...a: Parameters<typeof stub.script>[1][]) => stub.script("openai", ...a);
const ok = (cites: string[]) => ({ text: A.analysisAnswer(cites), usage: H.STUB_USAGE });
const garbage = { text: "not json at all", usage: H.STUB_USAGE };
const calls = () => stub.requests("openai").length;

async function oneRun(n = 1) {
	const seeded = [];
	for (let i = 0; i < n; i++) seeded.push(await A.seedConsented());
	const id = await A.queueRun(seeded.map((s) => s.sessionId));
	return { id, seeded };
}

describe("a run", () => {
	test("a good answer is stored with composite citations", async () => {
		const { id, seeded } = await oneRun(2);
		script(ok([`S1E${seeded[0]?.editId}`, `S2E${seeded[1]?.editId}`]));
		await A.drain();
		const row = await A.runRow(id);
		expect(row?.status).toBe("succeeded");
		const report = row?.report as {
			accomplishments: Array<{ evidence: string[]; verification: string }>;
		};
		expect(report.accomplishments[0]?.evidence).toEqual([
			`S1E${seeded[0]?.editId}`,
			`S2E${seeded[1]?.editId}`,
		]);
		expect(row?.activeSubject).toBeNull();
		expect(await H.daySpend()).toBe(row?.costCents ?? -1);
	});

	test("kill switch on before claim: no model call", async () => {
		const { id } = await oneRun();
		await H.setAiSetting("ai.killSwitch", true);
		await A.drain();
		expect(calls()).toBe(0);
		const row = await A.runRow(id);
		expect(row?.lastErrorCode).toBe("ai_inactive");
		// Stopped at the first gate, before anything was reserved: its quota unit went back.
		expect(row?.spendReserved).toBe(false);
		expect(row?.quotaReleased).toBe(true);
	});

	test("kill switch flipped during the first call: no repair call", async () => {
		const { id } = await oneRun();
		const gate = stub.createGate();
		script({ ...garbage, gate });
		const done = A.drain();
		await gate.arrived;
		await H.setAiSetting("ai.killSwitch", true);
		gate.release();
		await done;
		expect(calls()).toBe(1);
		expect((await A.runRow(id))?.lastErrorCode).toBe("ai_inactive");
	});

	test("provider_timeout only on our deadline", async () => {
		const { id } = await oneRun();
		const gate = stub.createGate();
		script({ ...garbage, gate });
		_setAnalysisWorkerHooksForTest({ callTimeoutMs: 100 });
		await A.drain();
		expect((await A.runRow(id))?.lastErrorCode).toBe("provider_timeout");
		stub.releaseGates();
		const second = await oneRun();
		script({ text: "", status: 504, errorBody: "gateway" });
		_setAnalysisWorkerHooksForTest(null);
		await A.drain();
		expect((await A.runRow(second.id))?.lastErrorCode).toBe("provider_error");
	});

	test("lease expiry aborts the call", async () => {
		const { id } = await oneRun();
		const gate = stub.createGate();
		script({ ...garbage, gate });
		_setAnalysisWorkerHooksForTest({ leaseSeconds: 0.2 });
		await A.drain();
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("interrupted");
		expect(row?.activeSubject).toBeNull();
	});

	test("graceful exit settles and marks interrupted", async () => {
		const { id } = await oneRun();
		const gate = stub.createGate();
		script({ ...garbage, gate });
		const done = A.drain();
		await gate.arrived;
		await stopAnalysisWorker(2000);
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("interrupted");
	});

	test("busy requeue gives the attempt back", async () => {
		const { id } = await oneRun();
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const jobs: Promise<unknown>[] = [];
		const fill = () => {
			for (let i = 0; i < 300; i++) jobs.push(runInOwnTurn(() => held).catch(() => undefined));
		};
		fill();
		// The first job starts on a later turn and frees one place in the queue: let it start, then fill the
		// place again, so the queue is full for the whole run whichever dialect's awaits take macrotasks.
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		fill();
		await A.drain();
		release();
		await Promise.all(jobs);
		const row = await A.runRow(id);
		expect(row?.status).toBe("queued");
		expect(row?.attemptCount).toBe(0);
		expect(calls()).toBe(0);
	});
});

describe("consent and authority", () => {
	test("withdraw while queued cancels the run", async () => {
		const { id, seeded } = await oneRun();
		await consent.withdrawConsent(seeded[0]?.sessionId ?? "");
		expect((await A.runRow(id))?.status).toBe("cancelled");
		await A.drain();
		expect(calls()).toBe(0);
	});

	test("withdraw during the call fails the run and stores nothing", async () => {
		const { id, seeded } = await oneRun();
		const gate = stub.createGate();
		script({ ...ok([`S1E${seeded[0]?.editId}`]), gate });
		const done = A.drain();
		await gate.arrived;
		await consent.withdrawConsent(seeded[0]?.sessionId ?? "");
		gate.release();
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_withdrawn");
		expect(row?.report).toBeNull();
	});

	test("withdraw every session leaves no report", async () => {
		const { id, seeded } = await oneRun(2);
		const gate = stub.createGate();
		script({ ...ok([]), gate });
		const done = A.drain();
		await gate.arrived;
		for (const s of seeded) await consent.withdrawConsent(s.sessionId);
		gate.release();
		await done;
		expect((await A.runRow(id))?.report).toBeNull();
	});

	test("session deleted mid-run is excluded and hidden", async () => {
		const { id, seeded } = await oneRun(2);
		await getDb()
			.delete(sessions)
			.where(eq(sessions.sessionId, seeded[1]?.sessionId ?? ""));
		script(ok([`S1E${seeded[0]?.editId}`]));
		await A.drain();
		const row = await A.runRow(id);
		expect(row?.status).toBe("succeeded");
		expect(row?.excludedSessionIds).toEqual([seeded[1]?.sessionId]);
		const view = await store.getRunForViewer(id, {
			userId: null,
			keyId: null,
			role: "admin",
			mode: "solo",
		});
		expect(view?.kind).toBe("tombstone");
	});

	test("re-grant after creation does not revive", async () => {
		const { id, seeded } = await oneRun();
		script(ok([`S1E${seeded[0]?.editId}`]));
		await A.drain();
		await consent.withdrawConsent(seeded[0]?.sessionId ?? "");
		expect((await A.runRow(id))?.report).toBeNull();
		await Bun.sleep(5);
		await consent.grantConsent({
			sessionId: seeded[0]?.sessionId ?? "",
			expectedOwnerUserId: null,
			actor: { userId: null, label: "anonymous", role: "admin", mode: "solo" },
		});
		const view = await store.getRunForViewer(id, {
			userId: null,
			keyId: null,
			role: "admin",
			mode: "solo",
		});
		expect(view?.kind).toBe("tombstone");
		expect((await A.runRow(id))?.report).toBeNull();
	});

	test("owner change while queued: no model call", async () => {
		const a = await T.seedLocalUser("own-a");
		const b = await T.seedLocalUser("own-b");
		await T.setStoredMode("team");
		const s = await A.seedConsented({
			ownerUserId: a.id,
			actor: { userId: a.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { userId: a.id });
		await getDb()
			.update(sessions)
			.set({ ownerUserId: b.id })
			.where(eq(sessions.sessionId, s.sessionId));
		await A.drain();
		expect(calls()).toBe(0);
		expect(["consent_missing", "not_authorized"]).toContain(
			(await A.runRow(id))?.lastErrorCode ?? "",
		);
	});

	test("owner returning A to B to A leaves no consent", async () => {
		const a = await T.seedLocalUser("ret-a");
		const b = await T.seedLocalUser("ret-b");
		await T.setStoredMode("team");
		const s = await A.seedConsented({
			ownerUserId: a.id,
			actor: { userId: a.id, label: "user", role: "member", mode: "team" },
		});
		for (const owner of [b.id, a.id])
			await getDb()
				.update(sessions)
				.set({ ownerUserId: owner })
				.where(eq(sessions.sessionId, s.sessionId));
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(false);
	});

	test("owner returning null to user to null leaves no consent", async () => {
		const a = await T.seedLocalUser("nul-a");
		const s = await A.seedConsented();
		for (const owner of [a.id, null])
			await getDb()
				.update(sessions)
				.set({ ownerUserId: owner })
				.where(eq(sessions.sessionId, s.sessionId));
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(false);
	});

	test("switch to team voids a grant by someone other than the owner", async () => {
		const s = await A.seedConsented();
		const id = await A.queueRun([s.sessionId]);
		const admin = await T.seedLocalUser("sw-admin", "admin");
		restoreAuth();
		await setMode({ mode: "team", serviceKeyDecisions: [] }, { userId: admin.id, label: "user" });
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(false);
		await A.drain();
		expect(calls()).toBe(0);
		expect(["failed", "cancelled"]).toContain((await A.runRow(id))?.status ?? "");
	});

	test("key requester whose owner is disabled fails not_authorized", async () => {
		const owner = await T.seedLocalUser("keyown");
		await T.setStoredMode("team");
		const key = await T.seedKey("an-key", ["manage"], owner.id);
		const s = await A.seedConsented({
			ownerUserId: owner.id,
			actor: { userId: owner.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { keyId: key.id });
		await getDb()
			.update(users)
			.set({ disabledAt: new Date().toISOString() })
			.where(eq(users.id, owner.id));
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(id))?.lastErrorCode).toBe("not_authorized");
	});

	test("equal granted_at and created_at stays visible", async () => {
		const s = await A.seedConsented();
		const state = await consent.getConsentState(s.sessionId);
		const id = await A.queueRun([s.sessionId], { now: new Date(state.grantedAt ?? "") });
		const view = await store.getRunForViewer(id, {
			userId: null,
			keyId: null,
			role: "admin",
			mode: "solo",
		});
		expect(view?.kind).toBe("run");
	});

	test("late success write after purge cannot resurrect", async () => {
		const { id, seeded } = await oneRun();
		const claim = await store.claimNextRun(900);
		await consent.withdrawConsent(seeded[0]?.sessionId ?? "");
		const outcome = await store.completeRun(
			id,
			claim?.leaseToken ?? "",
			{
				report: {
					overview: "x",
					accomplishments: [],
					validations: [],
					unfinished: [],
					decisions: [],
				},
			} as unknown as Parameters<typeof store.completeRun>[2],
			[],
		);
		expect(outcome).toBe("lost");
		expect((await A.runRow(id))?.report).toBeNull();
	});

	test("requester disabled mid-run fails not_authorized", async () => {
		const u = await T.seedLocalUser("midrun");
		await T.setStoredMode("team");
		const s = await A.seedConsented({
			ownerUserId: u.id,
			actor: { userId: u.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { userId: u.id });
		const gate = stub.createGate();
		script({ ...garbage, gate });
		const done = A.drain();
		await gate.arrived;
		await getDb()
			.update(users)
			.set({ disabledAt: new Date().toISOString() })
			.where(eq(users.id, u.id));
		gate.release();
		await done;
		expect(calls()).toBe(1);
		expect((await A.runRow(id))?.lastErrorCode).toBe("not_authorized");
	});

	test("requester demoted loses another member's session", async () => {
		const admin = await T.seedLocalUser("dem-admin", "admin");
		const member = await T.seedLocalUser("dem-member");
		await T.setStoredMode("team");
		const s = await A.seedConsented({
			ownerUserId: member.id,
			actor: { userId: member.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { userId: admin.id });
		await getDb().update(users).set({ role: "user" }).where(eq(users.id, admin.id));
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(id))?.lastErrorCode).toBe("not_authorized");
	});
});

describe("authority fixes (review batch)", () => {
	test("with auth off a run the person started is theirs, in the detail and in the list", async () => {
		const { id } = await oneRun();
		const viewer = { userId: null, keyId: null, role: "admin" as const, mode: "solo" as const };
		const view = await store.getRunForViewer(id, viewer);
		expect(view?.mine).toBe(true);
		const { summaryLeaseSeconds } = await import("../session-summary/service-limits.js");
		expect(view?.kind === "run" && view.stopsAfterSeconds).toBe(summaryLeaseSeconds());
		const list = await store.listRunsForViewer(viewer);
		expect(list.find((r) => r.id === id)?.mine).toBe(true);
	});

	test("a run whose own key was revoked stops, even though a person owns the key", async () => {
		const owner = await T.seedLocalUser("revoke-own");
		await T.setStoredMode("team");
		const key = await T.seedKey("an-revoked", ["manage"], owner.id);
		const s = await A.seedConsented({
			ownerUserId: owner.id,
			actor: { userId: owner.id, label: "user", role: "member", mode: "team" },
		});
		// Both ids set, as the route records a request made with an owned key.
		const id = await A.queueRun([s.sessionId], { userId: owner.id, keyId: key.id });
		await getDb()
			.update((await import("../../../db/schema/index.js")).apiKeys)
			.set({ isActive: false })
			.where(eq((await import("../../../db/schema/index.js")).apiKeys.id, key.id));
		await A.drain();
		expect(calls()).toBe(0);
		expect((await A.runRow(id))?.lastErrorCode).toBe("not_authorized");
	});

	test("an owner change between the consent check and dispatch stops the send", async () => {
		const a = await T.seedLocalUser("race-a");
		const b = await T.seedLocalUser("race-b");
		await T.setStoredMode("team");
		const s = await A.seedConsented({
			ownerUserId: a.id,
			actor: { userId: a.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { userId: a.id });
		const claimed = await store.claimNextRun(60);
		expect(claimed?.row.id).toBe(id);
		const token = claimed?.leaseToken ?? "";
		// Consent is valid: the renewal goes through.
		expect(await store.renewLeaseIfConsented(id, token, 60)).toBe("ok");
		// The owner changes after every earlier check: the same call now refuses, and says why.
		await getDb()
			.update(sessions)
			.set({ ownerUserId: b.id })
			.where(eq(sessions.sessionId, s.sessionId));
		expect(await store.renewLeaseIfConsented(id, token, 60)).toBe("consent_lost");
		expect(await store.renewLeaseIfConsented(id, "not-the-token", 60)).toBe("lost");
	});

	test("a withdrawal aborts the call in flight without waiting for the provider", async () => {
		const { id, seeded } = await oneRun();
		const gate = stub.createGate();
		script({ ...ok([`S1E${seeded[0]?.editId}`]), gate });
		const done = A.drain();
		await gate.arrived;
		await consent.withdrawConsent(seeded[0]?.sessionId ?? "");
		// The gate is never released: the run must end by itself.
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_withdrawn");
		expect(row?.report).toBeNull();
	});

	async function inFlightTeamRun() {
		const a = await T.seedLocalUser("flight-a");
		const b = await T.seedLocalUser("flight-b");
		await T.setStoredMode("team");
		const key = await T.seedKey("an-flight", ["manage"], a.id);
		const s = await A.seedConsented({
			ownerUserId: a.id,
			actor: { userId: a.id, label: "user", role: "member", mode: "team" },
		});
		const id = await A.queueRun([s.sessionId], { userId: a.id, keyId: key.id });
		const gate = stub.createGate();
		script({ ...ok([`S1E${s.editId}`]), gate });
		const done = A.drain();
		await gate.arrived;
		return { a, b, key, s, id, gate, done };
	}

	test("a key revoked while the call is in flight aborts it, and nothing is stored", async () => {
		const { key, id, done } = await inFlightTeamRun();
		const { apiKeys } = await import("../../../db/schema/index.js");
		await getDb().update(apiKeys).set({ isActive: false }).where(eq(apiKeys.id, key.id));
		const { requestWsRevalidation } = await import("../../../ws/revalidation.js");
		await requestWsRevalidation();
		// The gate is never released: the run must end by itself.
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_missing");
		expect(row?.report).toBeNull();
	});

	test("an owner change while the call is in flight aborts it, and nothing is stored", async () => {
		const { b, s, id, done } = await inFlightTeamRun();
		await getDb()
			.update(sessions)
			.set({ ownerUserId: b.id })
			.where(eq(sessions.sessionId, s.sessionId));
		const { requestWsRevalidation } = await import("../../../ws/revalidation.js");
		await requestWsRevalidation();
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_missing");
		expect(row?.report).toBeNull();
	});

	test("an answer that arrives after consent was lost is dropped, keeping only metadata", async () => {
		// No revalidation signal (another replica): the call completes, the storing transaction re-checks.
		const { b, s, id, gate, done } = await inFlightTeamRun();
		await getDb()
			.update(sessions)
			.set({ ownerUserId: b.id })
			.where(eq(sessions.sessionId, s.sessionId));
		gate.release();
		await done;
		const row = await A.runRow(id);
		expect(row?.status).toBe("failed");
		expect(row?.lastErrorCode).toBe("consent_missing");
		expect(row?.report).toBeNull();
		expect(row?.purgedReason).toBe("consent_missing");
		expect(calls()).toBe(1);
	});

	test("an env-locked team boot removes a grant made in solo", async () => {
		const s = await A.seedConsented();
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(true);
		const { voidSoloEraConsentAtBoot } = await import("../../instance-mode.js");
		expect(await voidSoloEraConsentAtBoot()).toBe(0); // solo: nothing to do
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(true);
		const previous = process.env.AGENTPULSE_MODE;
		process.env.AGENTPULSE_MODE = "team";
		try {
			expect(await voidSoloEraConsentAtBoot()).toBe(1);
		} finally {
			// biome-ignore lint/performance/noDelete: an unset variable, not the string "undefined"
			if (previous === undefined) delete process.env.AGENTPULSE_MODE;
			else process.env.AGENTPULSE_MODE = previous;
		}
		expect((await consent.getConsentState(s.sessionId)).valid).toBe(false);
	});
});

describe("the window decides what is read", () => {
	test("a long session read for an earlier day reads that day's evidence", async () => {
		const sessionId = `an-window-${crypto.randomUUID().slice(0, 6)}`;
		await H.seedSession(sessionId);
		const earlier = new Date(Date.now() - 2 * 86_400_000);
		const at = toDbTimestamp(earlier);
		const [promptId, editId] = await H.seedEvents(sessionId, [
			{ ...H.prompt("Add retry to the uploader."), createdAt: at },
			{ ...H.edit("src/uploader.ts"), createdAt: at },
		]);
		// Far more recent prompts and edits than the read caps (300 and 800) take, so a newest-first read never gets back.
		await H.seedEvents(sessionId, [
			...Array.from({ length: 400 }, (_, i) => H.prompt(`later prompt ${i}`)),
			...Array.from({ length: 900 }, (_, i) => H.edit(`src/later-${i}.ts`)),
		]);
		await consent.grantConsent({
			sessionId,
			expectedOwnerUserId: null,
			actor: { userId: null, label: "anonymous", role: "admin", mode: "solo" },
		});
		const id = await A.queueRun([sessionId], {
			window: {
				from: new Date(earlier.getTime() - 3_600_000),
				to: new Date(earlier.getTime() + 3_600_000),
			},
		});
		script(ok([`S1E${editId}`]));
		await A.drain();
		const row = await A.runRow(id);
		expect(row?.lastErrorCode).toBeNull();
		expect(row?.status).toBe("succeeded");
		expect(promptId).toBeGreaterThan(0);
	});
});
