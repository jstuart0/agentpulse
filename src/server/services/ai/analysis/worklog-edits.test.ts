/**
 * Saved versions of a day's log (AGEN-166): the save, choose and delete rules, and which version the day shows.
 * One test per row of the version table; every row also checks that the list of days agrees with the day.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";
import type { WorklogDayView } from "../../../../shared/analysis-worklog.js";
import { countDbCalls } from "../../../test-utils/db-call-counter.js";
import { resetIdentityState } from "../../../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	seedLocalUser,
	setStoredMode,
} from "../../../test-utils/team-fixtures.js";
import * as fx from "../../../test-utils/worklog-fixture.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { aiAnalysisRuns, analysisWorklogEdits, analysisWorklogStanding } = await import(
	"../../../db/schema/index.js"
);
const edits = await import("./worklog-edits.js");
const wl = await import("./worklog.js");
const { runRetentionPass } = await import("../../retention-service.js");

const DATE = "2033-03-09";
const OTHER_DATE = "2033-03-08";
const solo = { userId: null, keyId: null, role: "admin" as const, mode: "solo" as const };
type Viewer = Parameters<typeof wl.worklogDayView>[2];
const member = (userId: string): Viewer => ({ userId, keyId: null, role: "member", mode: "team" });
const admin = (userId: string): Viewer => ({ userId, keyId: null, role: "admin", mode: "team" });

beforeAll(() => initializeDatabase());
async function reset() {
	await fx.cleanWorklogFixture();
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset);
afterEach(reset);

interface LogOptions {
	at?: number;
	date?: string;
	subject?: string;
	userId?: string | null;
	ownerUserId?: string | null;
	createdAt?: string;
	overview?: string;
}

/** A finished log over its own consented session; a higher `at` is a newer log of the date. */
async function log(opts: LogOptions = {}) {
	const date = opts.date ?? DATE;
	const sessionId = await fx.seedLogSession({
		at: fx.stamp(date),
		ownerUserId: opts.ownerUserId ?? opts.userId ?? null,
	});
	const runId = await fx.insertRun({
		subject: opts.subject ?? "local",
		userId: opts.userId ?? null,
		date,
		sessionIds: [sessionId],
		createdAt: opts.createdAt ?? `2033-03-10T0${opts.at ?? 1}:00:00.000Z`,
		report: { ...fx.REPORT, overview: opts.overview ?? `Overview ${opts.at ?? 1}.` },
	});
	return { runId, sessionId };
}

const day = (viewer: Viewer = solo, subject = "local", date = DATE) =>
	wl.worklogDayView(subject, date, viewer);
const tokenOf = async (viewer: Viewer = solo, subject = "local") =>
	(await day(viewer, subject)).choiceToken ?? null;

const save = async (
	runId: string,
	text: string,
	over: Partial<Parameters<typeof edits.saveWorklogEdit>[0]> = {},
) =>
	edits.saveWorklogEdit({
		subject: "local",
		date: DATE,
		runId,
		baseToken: await tokenOf(),
		text,
		viewer: solo,
		...over,
	});

const choose = async (runId: string, editId: string | null) =>
	edits.chooseWorklogVersion({
		subject: "local",
		date: DATE,
		runId,
		editId,
		baseToken: await tokenOf(),
		viewer: solo,
	});

const remove = async (editId: string, over: { baseToken?: string | null } = {}) =>
	edits.deleteWorklogEdit({
		subject: "local",
		date: DATE,
		editId,
		baseToken: over.baseToken === undefined ? await tokenOf() : over.baseToken,
	});

/** The day, after checking that the list of days says the same about it. */
async function shown(viewer: Viewer = solo, subject = "local"): Promise<WorklogDayView> {
	const view = await day(viewer, subject);
	const [entry] = await wl.listWorklogDays(subject, DATE, DATE, viewer);
	expect(entry?.state ?? "none").toBe(view.state);
	if (view.state === "log" || view.state === "tombstone") {
		expect(entry?.runId).toBe(view.run?.id ?? null);
	}
	expect(entry?.edited === true).toBe(Boolean(view.edit));
	return view;
}

const removedRuns = (view: WorklogDayView) =>
	(view.versions ?? []).filter((v) => v.removed).map((v) => v.runId);
const listedRuns = (view: WorklogDayView) => [
	...new Set((view.versions ?? []).map((v) => v.runId)),
];
const inUse = (view: WorklogDayView) =>
	(view.versions ?? []).filter((v) => v.inUse).map((v) => [v.runId, v.editId]);

const editCount = async (runId: string) =>
	(
		await getDb()
			.select({ id: analysisWorklogEdits.id })
			.from(analysisWorklogEdits)
			.where(eq(analysisWorklogEdits.runId, runId))
	).length;
const standingRows = () => getDb().select().from(analysisWorklogStanding);
const counterOf = async (runId: string) =>
	(
		await getDb()
			.select({ n: aiAnalysisRuns.lastEditVersion })
			.from(aiAnalysisRuns)
			.where(eq(aiAnalysisRuns.id, runId))
	)[0]?.n;

describe("which version the day shows", () => {
	test("row 1: no choice, one log: its generated text", async () => {
		const r1 = await log();
		const view = await shown();
		expect(view.state).toBe("log");
		expect(view.run?.id).toBe(r1.runId);
		expect(view.edit).toBeNull();
		expect(view.choiceToken).toBeNull();
		expect(view.canEdit).toBe(true);
		expect(view.draftText).toContain("## What was done");
		expect(inUse(view)).toEqual([[r1.runId, null]]);
	});

	test("row 2: no choice, a newer log: the newer one, the older in the list", async () => {
		const r1 = await log({ at: 1 });
		const r2 = await log({ at: 2 });
		const view = await shown();
		expect(view.run?.id).toBe(r2.runId);
		expect(view.newer).toBeNull();
		expect(listedRuns(view)).toEqual([r2.runId, r1.runId]);
	});

	test("row 3: no choice, the newer log hidden: its tombstone, the older can be picked", async () => {
		const r1 = await log({ at: 1 });
		const r2 = await log({ at: 2 });
		await fx.removeConsent(r2.sessionId);
		const view = await shown();
		expect(view.state).toBe("tombstone");
		expect(view.run?.id).toBe(r2.runId);
		expect(removedRuns(view)).toEqual([r2.runId]);
		await choose(r1.runId, null);
		const after = await shown();
		expect(after.state).toBe("log");
		expect(after.run?.id).toBe(r1.runId);
	});

	test("row 4: no choice, the older log hidden: the newer, the older listed as removed", async () => {
		const r1 = await log({ at: 1 });
		const r2 = await log({ at: 2 });
		await fx.removeConsent(r1.sessionId);
		const view = await shown();
		expect(view.run?.id).toBe(r2.runId);
		expect(view.state).toBe("log");
		expect(removedRuns(view)).toEqual([r1.runId]);
	});

	test("row 5: an edit in use: the edit", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "My own words.");
		const view = await shown();
		expect(view.state).toBe("log");
		expect(view.edit).toMatchObject({ id: e1.editId, version: 1, text: "My own words." });
		expect(view.draftText).toBe("My own words.");
		expect(view.markdown).toContain("Overview 1.");
		expect(view.choiceToken).toBe(e1.token);
		expect(inUse(view)).toEqual([[r1.runId, e1.editId]]);
	});

	test("row 6: an edit in use stays when a newer log appears", async () => {
		const r1 = await log({ at: 1 });
		const e1 = await save(r1.runId, "Mine.");
		const r2 = await log({ at: 2 });
		const view = await shown();
		expect(view.edit?.id).toBe(e1.editId);
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: false });
		expect(view.choiceToken).toBe(e1.token);
	});

	test("row 7: an edit in use, the newer log hidden: still the edit", async () => {
		const r1 = await log({ at: 1 });
		const e1 = await save(r1.runId, "Mine.");
		const r2 = await log({ at: 2 });
		await fx.removeConsent(r2.sessionId);
		const view = await shown();
		expect(view.edit?.id).toBe(e1.editId);
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: true });
		expect(removedRuns(view)).toEqual([r2.runId]);
	});

	test("row 8: the log in use hidden: its tombstone, never the newer log", async () => {
		const r1 = await log({ at: 1 });
		await save(r1.runId, "SENTINEL-EDIT");
		const r2 = await log({ at: 2 });
		await fx.removeConsent(r1.sessionId);
		const view = await shown();
		expect(view.state).toBe("tombstone");
		expect(view.run?.id).toBe(r1.runId);
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: false });
		expect(removedRuns(view)).toEqual([r1.runId]);
		expect(JSON.stringify(view)).not.toContain("SENTINEL-EDIT");
		expect([view.markdown, view.draftText, view.edit]).toEqual([null, null, null]);
		expect(view.canEdit).toBe(false);
	});

	test("row 9: both logs hidden: the tombstone of the one in use, both listed as removed", async () => {
		const r1 = await log({ at: 1 });
		await save(r1.runId, "Mine.");
		const r2 = await log({ at: 2 });
		await fx.removeConsent(r1.sessionId);
		await fx.removeConsent(r2.sessionId);
		const view = await shown();
		expect(view.state).toBe("tombstone");
		expect(view.run?.id).toBe(r1.runId);
		expect(removedRuns(view)).toEqual([r2.runId, r1.runId]);
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: true });
	});

	test("row 10: the older generated log chosen stays", async () => {
		const r1 = await log({ at: 1 });
		const r2 = await log({ at: 2 });
		await choose(r1.runId, null);
		const view = await shown();
		expect(view.run?.id).toBe(r1.runId);
		expect(view.edit).toBeNull();
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: false });
	});

	for (const kind of ["generated log", "edit"] as const) {
		test(`row 11: the newer ${kind} in use, then hidden: its tombstone, never the older`, async () => {
			const r1 = await log({ at: 1 });
			const r2 = await log({ at: 2 });
			if (kind === "edit") await save(r2.runId, "Mine.");
			else await choose(r2.runId, null);
			await fx.removeConsent(r2.sessionId);
			const view = await shown();
			expect(view.state).toBe("tombstone");
			expect(view.run?.id).toBe(r2.runId);
			await choose(r1.runId, null);
			expect((await shown()).run?.id).toBe(r1.runId);
		});
	}

	test("row 12: an earlier edit chosen over a later one", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "First.");
		const e2 = await save(r1.runId, "Second.");
		await choose(r1.runId, e1.editId);
		const view = await shown();
		expect(view.edit?.text).toBe("First.");
		expect((view.versions ?? []).map((v) => v.editId)).toEqual([null, e2.editId, e1.editId]);
		expect(inUse(view)).toEqual([[r1.runId, e1.editId]]);
	});

	test("row 13: the generated log chosen while an edit exists", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "Mine.");
		await choose(r1.runId, null);
		const view = await shown();
		expect(view.edit).toBeNull();
		expect((view.versions ?? []).map((v) => v.editId)).toEqual([null, e1.editId]);
		expect(inUse(view)).toEqual([[r1.runId, null]]);
	});

	test("row 14: deleting the edit in use puts its own generated log in use", async () => {
		const r1 = await log({ at: 1 });
		const e1 = await save(r1.runId, "Mine.");
		const r2 = await log({ at: 2 });
		const result = await remove(e1.editId);
		expect(result).toMatchObject({ runId: r1.runId, version: 1, wasInUse: true });
		expect(result.token).not.toBe(e1.token);
		const view = await shown();
		expect(view.run?.id).toBe(r1.runId);
		expect(view.edit).toBeNull();
		expect(view.choiceToken).toBe(result.token);
		expect(view.newer).toMatchObject({ runId: r2.runId, removed: false });
	});

	test("row 15: deleting another edit leaves what is shown alone", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "First.");
		const e2 = await save(r1.runId, "Second.");
		await choose(r1.runId, e1.editId);
		const result = await remove(e2.editId);
		expect(result.wasInUse).toBe(false);
		const view = await shown();
		expect(view.edit?.id).toBe(e1.editId);
		expect(view.choiceToken).toBe(result.token);
		expect(await editCount(r1.runId)).toBe(1);
	});

	for (const [row, label, extra] of [
		[16, "a running", { status: "running" as const }],
		[17, "a failed", { status: "failed" as const }],
		[18, "a no-sessions", { noSessions: true }],
	] as const) {
		test(`row ${row}: ${label} newer run leaves the edit in use`, async () => {
			const r1 = await log();
			const e1 = await save(r1.runId, "Mine.");
			await fx.insertRun({
				subject: "local",
				date: DATE,
				createdAt: "2033-03-10T05:00:00.000Z",
				...extra,
			});
			const view = await shown();
			expect(view.state).toBe("log");
			expect(view.edit?.id).toBe(e1.editId);
			expect(view.newer).toBeNull();
			expect(view.latest?.status).toBe("status" in extra ? extra.status : "succeeded");
		});
	}

	test("row 19: the chosen log deleted at 90 days: the newer log is shown", async () => {
		const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
		const r1 = await log({ at: 1, createdAt: old });
		await fx.backdateConsent(r1.sessionId, new Date(Date.parse(old) - 1000).toISOString());
		await save(r1.runId, "Mine.");
		const r2 = await log({ at: 2 });
		await runRetentionPass();
		const view = await shown();
		expect(view.state).toBe("log");
		expect(view.run?.id).toBe(r2.runId);
		expect(view.choiceToken).toBeNull();
		expect(await standingRows()).toEqual([]);
	});

	for (const [label, state, extra] of [
		["no sessions", "no_sessions", { noSessions: true }],
		["a failed run", "failed", { status: "failed" as const }],
		["a pending run", "pending", { status: "queued" as const }],
	] as const) {
		test(`row 20: ${label} only: the v1 state, nothing to edit`, async () => {
			const runId = await fx.insertRun({ subject: "local", date: DATE, ...extra });
			const view = await shown();
			expect(view.state).toBe(state);
			expect(view.canEdit).toBe(false);
			expect(view.versions).toEqual([]);
			await expect(save(runId, "Mine.")).rejects.toMatchObject({
				code: "worklog_version_not_found",
			});
		});
	}

	test("a row in use that names a missing edit reads as a tombstone, not as another version", async () => {
		const r1 = await log();
		await fx.setStanding({ subject: "local", date: DATE, runId: r1.runId, editId: "gone" });
		const view = await shown();
		expect(view.state).toBe("tombstone");
		expect(view.markdown).toBeNull();
		expect(view.draftText).toBeNull();
	});
});

describe("saving", () => {
	test("keeps the last 20 edits and never reuses a number", async () => {
		const r1 = await log();
		const saved: Awaited<ReturnType<typeof save>>[] = [];
		for (let i = 1; i <= 20; i++) saved.push(await save(r1.runId, `v${i}`));
		expect(saved.every((s) => s.prunedEditId === null)).toBe(true);
		const last = await save(r1.runId, "v21");
		expect(last).toMatchObject({ version: 21, prunedEditId: saved[0]?.editId });
		expect(await editCount(r1.runId)).toBe(20);
		expect((await shown()).edit?.text).toBe("v21");
		expect((await save(r1.runId, "v22")).version).toBe(22);
		const highest = await save(r1.runId, "v23");
		await remove(highest.editId);
		expect((await save(r1.runId, "v24")).version).toBe(24);
	});

	test("the size cap: 64,000 units are saved, one more is refused and writes nothing", async () => {
		const r1 = await log();
		await expect(save(r1.runId, "a".repeat(64_001))).rejects.toMatchObject({
			code: "worklog_text_too_long",
		});
		expect(await editCount(r1.runId)).toBe(0);
		expect(await standingRows()).toEqual([]);
		await save(r1.runId, "a".repeat(64_000));
		expect((await day()).edit?.text.length).toBe(64_000);
	});

	test("stores text as typed, apart from NUL, lone surrogates and CRLF", async () => {
		const r1 = await log();
		const typed = "a\u0000b\ud800c\r\nd\r\ne  <x> @y http://z password=hunter2\u200b";
		await save(r1.runId, typed);
		expect((await day()).edit?.text).toBe(
			"a\u2400b\ufffdc\nd\ne  <x> @y http://z password=hunter2\u200b",
		);
	});

	test("a stale or missing token conflicts and writes nothing", async () => {
		const r1 = await log();
		const first = await save(r1.runId, "One.");
		await save(r1.runId, "Two.");
		for (const baseToken of [null, first.token, "nope"]) {
			await expect(save(r1.runId, "Late.", { baseToken })).rejects.toMatchObject({
				code: "worklog_version_conflict",
			});
			await expect(
				edits.chooseWorklogVersion({
					subject: "local",
					date: DATE,
					runId: r1.runId,
					editId: null,
					baseToken,
					viewer: solo,
				}),
			).rejects.toMatchObject({ code: "worklog_version_conflict" });
		}
		expect(await editCount(r1.runId)).toBe(2);
		expect(await counterOf(r1.runId)).toBe(2);
		expect((await day()).edit?.text).toBe("Two.");
	});

	test("a token sent when nobody has chosen conflicts", async () => {
		const r1 = await log();
		await expect(save(r1.runId, "x", { baseToken: "nope" })).rejects.toMatchObject({
			code: "worklog_version_conflict",
		});
		expect(await standingRows()).toEqual([]);
	});

	test("a newer generated log doesn't change the token or block a save", async () => {
		const r1 = await log({ at: 1 });
		const e1 = await save(r1.runId, "One.");
		await log({ at: 2 });
		expect((await day()).choiceToken).toBe(e1.token);
		await save(r1.runId, "Two.", { baseToken: e1.token });
	});

	test("a hidden or purged log refuses save and choose", async () => {
		const hidden = await log({ at: 1 });
		await fx.removeConsent(hidden.sessionId);
		// As a real purge leaves it: no report.
		const purged = await fx.insertRun({ subject: "local", date: DATE, purged: true, report: null });
		for (const runId of [hidden.runId, purged]) {
			await expect(save(runId, "x")).rejects.toMatchObject({ code: "worklog_version_gone" });
			await expect(choose(runId, null)).rejects.toMatchObject({ code: "worklog_version_gone" });
		}
		expect(await standingRows()).toEqual([]);
	});

	test("another subject's, date's or kind's run, and another run's edit, are not found", async () => {
		const mine = await log({ at: 1 });
		const other = await log({ at: 2 });
		const theirs = await log({ subject: "user:someone" });
		const elsewhere = await log({ date: OTHER_DATE });
		const report = await log({ at: 3 });
		await getDb()
			.update(aiAnalysisRuns)
			.set({ kind: "report" })
			.where(eq(aiAnalysisRuns.id, report.runId));
		const notFound = { code: "worklog_version_not_found" };
		for (const runId of [theirs.runId, elsewhere.runId, report.runId, "no-such-run"]) {
			await expect(save(runId, "x")).rejects.toMatchObject(notFound);
			await expect(choose(runId, null)).rejects.toMatchObject(notFound);
			await expect(wl.worklogVersionView("local", DATE, runId, null, solo)).rejects.toMatchObject(
				notFound,
			);
		}
		const e1 = await save(mine.runId, "Mine.");
		await expect(choose(other.runId, e1.editId)).rejects.toMatchObject(notFound);
		await expect(
			wl.worklogVersionView("local", DATE, other.runId, e1.editId, solo),
		).rejects.toMatchObject(notFound);
		const foreign = await fx.insertEdit({ runId: theirs.runId });
		await expect(remove(foreign)).rejects.toMatchObject(notFound);
		await expect(
			edits.deleteWorklogEdit({
				subject: "local",
				date: OTHER_DATE,
				editId: e1.editId,
				baseToken: null,
			}),
		).rejects.toMatchObject(notFound);
		expect(await editCount(theirs.runId)).toBe(1);
		expect(await editCount(mine.runId)).toBe(1);
	});
});

describe("deleting", () => {
	test("with no standing row it deletes without creating one", async () => {
		const r1 = await log();
		const editId = await fx.insertEdit({ runId: r1.runId });
		const result = await remove(editId, { baseToken: null });
		expect(result).toMatchObject({ token: null, wasInUse: false });
		expect(await editCount(r1.runId)).toBe(0);
		expect(await standingRows()).toEqual([]);
		await expect(remove(editId, { baseToken: null })).rejects.toMatchObject({
			code: "worklog_version_not_found",
		});
	});

	test("a stale, missing or unexpected token conflicts and keeps the edit", async () => {
		const r1 = await log();
		const unpinned = await fx.insertEdit({ runId: r1.runId, version: 9 });
		await expect(remove(unpinned, { baseToken: "nope" })).rejects.toMatchObject({
			code: "worklog_version_conflict",
		});
		const e1 = await save(r1.runId, "Mine.");
		await save(r1.runId, "Two.");
		for (const baseToken of [null, e1.token]) {
			await expect(remove(e1.editId, { baseToken })).rejects.toMatchObject({
				code: "worklog_version_conflict",
			});
		}
		expect(await editCount(r1.runId)).toBe(3);
	});

	test("an edit of a hidden log can still be deleted, and isn't listed", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "Mine.");
		await fx.removeConsent(r1.sessionId);
		expect((await day()).versions?.map((v) => v.editId)).toEqual([null]);
		await remove(e1.editId);
		expect(await editCount(r1.runId)).toBe(0);
		expect((await shown()).state).toBe("tombstone");
	});
});

describe("one version", () => {
	test("opens a generated log or an edit, with the token and whether it can be edited", async () => {
		const r1 = await log({ at: 1 });
		const e1 = await save(r1.runId, "Mine.");
		await log({ at: 2 });
		const generated = await wl.worklogVersionView("local", DATE, r1.runId, null, solo);
		expect(generated).toMatchObject({ date: DATE, edit: null, canEdit: true });
		expect(generated.draftText).toContain("Overview 1.");
		expect(generated.markdown).toContain("Overview 1.");
		expect(generated.choiceToken).toBe(e1.token);
		const edited = await wl.worklogVersionView("local", DATE, r1.runId, e1.editId, solo);
		expect(edited.edit).toMatchObject({ id: e1.editId, version: 1, text: "Mine." });
		expect(edited.draftText).toBe("Mine.");
	});

	test("a hidden log's version is a tombstone, and a purged log's edit is not found", async () => {
		const r1 = await log();
		const e1 = await save(r1.runId, "SENTINEL-EDIT");
		await fx.removeConsent(r1.sessionId);
		for (const editId of [null, e1.editId]) {
			const view = await wl.worklogVersionView("local", DATE, r1.runId, editId, solo);
			expect(view.run.kind).toBe("tombstone");
			expect([view.markdown, view.edit, view.draftText, view.canEdit]).toEqual([
				null,
				null,
				null,
				false,
			]);
			expect(JSON.stringify(view)).not.toContain("SENTINEL-EDIT");
		}
		await runRetentionPass();
		await expect(
			wl.worklogVersionView("local", DATE, r1.runId, e1.editId, solo),
		).rejects.toMatchObject({ code: "worklog_version_not_found" });
	});
});

describe("team viewers", () => {
	test("a log over a session this caller can't read refuses save and choose", async () => {
		await setStoredMode("team");
		const me = await seedLocalUser("wle-me");
		const them = await seedLocalUser("wle-them");
		const subject = wl.worklogSubject(me.id);
		const r1 = await log({ subject, userId: me.id, ownerUserId: them.id });
		const input = { subject, date: DATE, runId: r1.runId, baseToken: null, viewer: member(me.id) };
		await expect(edits.saveWorklogEdit({ ...input, text: "x" })).rejects.toMatchObject({
			code: "worklog_version_gone",
		});
		await expect(edits.chooseWorklogVersion({ ...input, editId: null })).rejects.toMatchObject({
			code: "worklog_version_gone",
		});
		expect(await standingRows()).toEqual([]);
	});

	test("the list agrees with the day for an owner, an admin and a former admin", async () => {
		await setStoredMode("team");
		const me = await seedLocalUser("wle-owner");
		const them = await seedLocalUser("wle-other");
		const boss = await seedLocalUser("wle-boss", "admin");
		const subject = wl.worklogSubject(me.id);
		const own = await log({ subject, userId: me.id });
		const e1 = await edits.saveWorklogEdit({
			subject,
			date: DATE,
			runId: own.runId,
			baseToken: null,
			text: "Mine.",
			viewer: member(me.id),
		});
		const ownView = await shown(member(me.id), subject);
		expect(ownView.edit?.id).toBe(e1.editId);
		expect(ownView.canEdit).toBe(true);
		const read = await shown(admin(boss.id), subject);
		expect(read.edit?.id).toBe(e1.editId);
		expect(read.canEdit).toBe(false);

		// A log over someone else's session: an admin reads it, the same person as a member doesn't.
		const bossSubject = wl.worklogSubject(boss.id);
		await log({ subject: bossSubject, userId: boss.id, ownerUserId: them.id });
		expect((await shown(admin(boss.id), bossSubject)).state).toBe("log");
		expect((await shown(member(boss.id), bossSubject)).state).toBe("tombstone");
		// Someone who owns neither sees nothing, in both places.
		expect((await shown(member(them.id), subject)).state).toBe("none");
	});

	test("the list costs the same four statements for 1 day and for 31", async () => {
		for (let i = 1; i <= 31; i++) {
			const date = `2033-05-${String(i).padStart(2, "0")}`;
			const r = await log({ date });
			if (i % 2 === 0) {
				await edits.saveWorklogEdit({
					subject: "local",
					date,
					runId: r.runId,
					baseToken: null,
					text: "x",
					viewer: solo,
				});
			}
		}
		let one: unknown[] = [];
		let all: unknown[] = [];
		const oneCalls = await countDbCalls(async () => {
			one = await wl.listWorklogDays("local", "2033-05-02", "2033-05-02", solo);
		});
		const allCalls = await countDbCalls(async () => {
			all = await wl.listWorklogDays("local", "2033-05-01", "2033-05-31", solo);
		});
		expect(one).toHaveLength(1);
		expect(all).toHaveLength(31);
		expect(all.filter((d) => (d as { edited?: boolean }).edited)).toHaveLength(15);
		expect(oneCalls).toBe(4);
		expect(allCalls).toBe(4);
	});
});
