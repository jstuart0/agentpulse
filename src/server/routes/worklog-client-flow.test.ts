/**
 * The work log's golden path as the dashboard drives it (AGEN-166): the real `analysis-api.ts` client against the
 * real app, so a path, method, body or error code the two disagree on fails here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { analysisApi } from "../../web/lib/analysis-api.js";
import { ApiError } from "../../web/lib/api.js";
import { enableAnalysis, resetAnalysisWorld } from "../test-utils/analysis-harness.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	cookieHeadersFor,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";
import * as fx from "../test-utils/worklog-fixture.js";

const { initializeDatabase } = await import("../db/client.js");
const { app } = await import("../app.js");
const limits = await import("../services/analysis-request-limit.js");
const wl = await import("../services/ai/analysis/worklog.js");

const DATE = "2033-03-09";
const realFetch = globalThis.fetch;

async function reset() {
	await fx.cleanWorklogFixture();
	await resetAnalysisWorld(null);
	await resetIdentityState();
	await clearInstanceSettings();
	limits._resetAnalysisLimitsForTest();
}
beforeAll(async () => {
	await initializeDatabase();
	await reset();
	await enableAnalysis();
});
afterAll(async () => {
	globalThis.fetch = realFetch;
	await reset();
});

describe("the dashboard's client against the app", () => {
	test("save, read, open the generated log, choose it, delete the edit, and meet a conflict", async () => {
		await setStoredMode("team");
		const person = await seedLocalUser("wc-a");
		const cookie = await cookieHeadersFor(person.id);
		globalThis.fetch = (async (path: string, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			for (const [name, value] of cookie) headers.set(name, value);
			headers.set("Sec-Fetch-Site", "same-origin");
			return app.request(path, { ...init, headers });
		}) as typeof fetch;

		const sessionId = await fx.seedLogSession({ at: fx.stamp(DATE), ownerUserId: person.id });
		const runId = await fx.insertRun({
			subject: wl.worklogSubject(person.id),
			userId: person.id,
			date: DATE,
			sessionIds: [sessionId],
			createdAt: "2033-03-10T01:00:00.000Z",
		});

		const first = await analysisApi.getWorklogDay(DATE);
		expect(first).toMatchObject({ state: "log", canEdit: true, choiceToken: null });

		const saved = await analysisApi.saveWorklogEdit(DATE, {
			runId,
			baseToken: null,
			text: "my own words",
		});
		const editId = saved.edit?.id as string;
		expect(saved.edit?.text).toBe("my own words");
		expect((await analysisApi.getWorklogDay(DATE)).draftText).toBe("my own words");

		const generated = await analysisApi.getWorklogVersion(DATE, runId, null);
		expect(generated.edit).toBeNull();
		expect(generated.draftText).toBe(first.draftText as string);
		expect((await analysisApi.getWorklogVersion(DATE, runId, editId)).edit?.text).toBe(
			"my own words",
		);

		const chosen = await analysisApi.chooseWorklogVersion(DATE, {
			runId,
			editId: null,
			baseToken: saved.choiceToken as string,
		});
		expect(chosen.edit).toBeNull();
		expect((await analysisApi.getWorklogDay(DATE)).choiceToken).toBe(chosen.choiceToken as string);

		const stale = await analysisApi
			.deleteWorklogEdit(DATE, editId, saved.choiceToken as string)
			.catch((err: unknown) => err);
		expect(stale).toBeInstanceOf(ApiError);
		expect([(stale as ApiError).status, (stale as ApiError).code]).toEqual([
			409,
			"worklog_version_conflict",
		]);

		const after = await analysisApi.deleteWorklogEdit(DATE, editId, chosen.choiceToken as string);
		expect(after.versions?.map((v) => v.editId)).toEqual([null]);
	});
});
