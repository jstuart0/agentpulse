/**
 * Saved work-log edits go wherever their run's content goes (AGEN-166): each removal is driven through its real
 * entry point, then the edit rows are counted. Event retention is left unset throughout.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import { resetAnalysisWorld } from "../test-utils/analysis-harness.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	cookieHeadersFor,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";
import {
	cleanWorklogFixture,
	insertEdit,
	insertRun,
	seedLogSession,
	setStanding,
	stamp,
} from "../test-utils/worklog-fixture.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { aiAnalysisRuns, analysisWorklogEdits, analysisWorklogStanding, settings } = await import(
	"../db/schema/index.js"
);
const { app } = await import("../app.js");
const { runRetentionPass } = await import("./retention-service.js");
const { setMode } = await import("./instance-mode.js");
const limits = await import("./analysis-request-limit.js");

beforeAll(() => initializeDatabase());

async function reset() {
	await cleanWorklogFixture();
	await resetAnalysisWorld(null);
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(settings).where(eq(settings.key, "eventsRetentionDays"));
	limits._resetAnalysisLimitsForTest();
}
beforeEach(reset);
afterEach(reset);

const DATE = "2033-03-02";
const CONTROL_DATE = "2033-03-03";

/** A finished log over one session, with a saved edit in use. */
async function editedLog(date: string, ownerUserId: string | null = null) {
	const sessionId = await seedLogSession({ at: stamp(date), ownerUserId });
	const runId = await insertRun({ subject: "local", date, sessionIds: [sessionId] });
	const editId = await insertEdit({ runId });
	await setStanding({ subject: "local", date, runId, editId });
	return { sessionId, runId };
}

const editsOf = async (runId: string) =>
	(
		await getDb()
			.select({ id: analysisWorklogEdits.id })
			.from(analysisWorklogEdits)
			.where(eq(analysisWorklogEdits.runId, runId))
	).length;
const choicesOf = async (runId: string) =>
	(
		await getDb()
			.select({ runId: analysisWorklogStanding.runId })
			.from(analysisWorklogStanding)
			.where(eq(analysisWorklogStanding.runId, runId))
	).length;
const purgedReasonOf = async (runId: string) =>
	(
		await getDb()
			.select({ reason: aiAnalysisRuns.purgedReason })
			.from(aiAnalysisRuns)
			.where(eq(aiAnalysisRuns.id, runId))
	)[0]?.reason;

/** The target lost its edit and kept its choice; the named control run kept both. */
async function expectOnlyTargetRemoved(target: string, control: string) {
	expect(await editsOf(target)).toBe(0);
	expect(await choicesOf(target)).toBe(1);
	expect(await editsOf(control)).toBe(1);
	expect(await choicesOf(control)).toBe(1);
}

async function request(userId: string, method: string, path: string, body?: unknown) {
	const headers = await cookieHeadersFor(userId);
	headers.set("Sec-Fetch-Site", "same-origin");
	headers.set("Content-Type", "application/json");
	const res = await app.request(`/api/v1${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	expect(res.status).toBe(200);
}

describe("saved edits are removed with their run's content", () => {
	test("withdrawing consent deletes them in the same request", async () => {
		const person = await seedLocalUser("we-withdraw");
		const target = await editedLog(DATE);
		const control = await editedLog(CONTROL_DATE);
		expect(await editsOf(target.runId)).toBe(1);

		await request(person.id, "PUT", `/sessions/${target.sessionId}/analysis-consent`, {
			consented: false,
		});

		await expectOnlyTargetRemoved(target.runId, control.runId);
	});

	test("a changed session owner: deleted by the next retention pass", async () => {
		await setStoredMode("team");
		const owner = await seedLocalUser("we-owner");
		const next = await seedLocalUser("we-next");
		const admin = await seedLocalUser("we-admin", "admin");
		const target = await editedLog(DATE, owner.id);
		const control = await editedLog(CONTROL_DATE, owner.id);

		await request(admin.id, "PATCH", `/sessions/${target.sessionId}/owner`, {
			ownerUserId: next.id,
		});
		await runRetentionPass();

		await expectOnlyTargetRemoved(target.runId, control.runId);
	});

	test("a deleted session: deleted by the next retention pass", async () => {
		const person = await seedLocalUser("we-delete");
		const target = await editedLog(DATE);
		const control = await editedLog(CONTROL_DATE);

		await request(person.id, "DELETE", `/sessions/${target.sessionId}`);
		await runRetentionPass();

		await expectOnlyTargetRemoved(target.runId, control.runId);
	});

	test("switching to team mode voids solo consent: deleted by the next retention pass", async () => {
		const admin = await seedLocalUser("we-switch", "admin");
		const owner = await seedLocalUser("we-keeper");
		const target = await editedLog(DATE);
		const control = await editedLog(CONTROL_DATE, owner.id);

		await setMode({ mode: "team", serviceKeyDecisions: [] }, { userId: admin.id, label: "user" });
		await runRetentionPass();

		await expectOnlyTargetRemoved(target.runId, control.runId);
	});

	test("an edit left on a purged run (an older binary purged it) is deleted by the pass", async () => {
		const runId = await insertRun({ subject: "local", date: DATE, purged: true });
		const editId = await insertEdit({ runId });
		await setStanding({ subject: "local", date: DATE, runId, editId });
		const control = await editedLog(CONTROL_DATE);
		expect(await editsOf(runId)).toBe(1);

		await runRetentionPass();

		await expectOnlyTargetRemoved(runId, control.runId);
		expect(await purgedReasonOf(runId)).toBe("retention");
	});

	test("deleting a run at 90 days takes its edits and the choice with it", async () => {
		const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
		const runId = await insertRun({ subject: "local", date: DATE, createdAt: old });
		const editId = await insertEdit({ runId });
		await setStanding({ subject: "local", date: DATE, runId, editId });
		const control = await editedLog(CONTROL_DATE);

		await runRetentionPass();

		expect(await purgedReasonOf(runId)).toBeUndefined();
		expect(await editsOf(runId)).toBe(0);
		expect(await choicesOf(runId)).toBe(0);
		expect(await editsOf(control.runId)).toBe(1);
	});
});
