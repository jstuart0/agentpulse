/**
 * The work log's version routes (AGEN-166) over the real app: who may read and write, what never comes back after
 * a consent change, what is audited, and that a failed statement never puts the person's text in a log. Real
 * SQLite by default, Postgres under AGENTPULSE_TEST_BACKEND=postgres.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { inspect } from "node:util";
import { eq, sql } from "drizzle-orm";
import "../db/__test_db.js";
import type { WorklogDayView, WorklogVersionView } from "../../shared/analysis-worklog.js";
import { enableAnalysis, resetAnalysisWorld } from "../test-utils/analysis-harness.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";
import * as fx from "../test-utils/worklog-fixture.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb, getSqlite } = await import("../db/client.js");
const { aiAnalysisRuns, analysisWorklogEdits, analysisWorklogStanding } = await import(
	"../db/schema/index.js"
);
const { app } = await import("../app.js");
const limits = await import("../services/analysis-request-limit.js");
const wl = await import("../services/ai/analysis/worklog.js");
const edits = await import("../services/ai/analysis/worklog-edits.js");
const { AI_KILL_SWITCH_KEY } = await import("../services/ai/feature.js");
const { setSetting } = await import("../test-utils/watcher-fixtures.js");

const DATE = "2033-03-09";
const OTHER_DATE = "2033-03-08";
const SECRET = "SENTINEL-worklog-hunter2";

beforeAll(() => initializeDatabase());
async function reset() {
	edits._setWorklogEditSeamsForTest(null);
	await fx.cleanWorklogFixture();
	await resetAnalysisWorld(null);
	await resetIdentityState();
	await clearInstanceSettings();
	limits._resetAnalysisLimitsForTest();
}
beforeEach(async () => {
	await reset();
	await enableAnalysis();
});
afterEach(reset);
afterAll(reset);

const browser = async (userId: string) => {
	const headers = await cookieHeadersFor(userId);
	headers.set("Sec-Fetch-Site", "same-origin");
	return headers;
};

async function team() {
	await setStoredMode("team");
	const a = await seedLocalUser("we-a");
	const b = await seedLocalUser("we-b");
	const admin = await seedLocalUser("we-admin", "admin");
	return {
		a,
		b,
		admin,
		asA: await browser(a.id),
		asB: await browser(b.id),
		asAdmin: await browser(admin.id),
	};
}

/** A finished log of `userId` over one consented session of theirs. */
async function log(userId: string, opts: { date?: string; hour?: number } = {}) {
	const date = opts.date ?? DATE;
	const sessionId = await fx.seedLogSession({ at: fx.stamp(date), ownerUserId: userId });
	const runId = await fx.insertRun({
		subject: wl.worklogSubject(userId),
		userId,
		date,
		sessionIds: [sessionId],
		createdAt: `2033-03-10T0${opts.hour ?? 1}:00:00.000Z`,
	});
	return { runId, sessionId };
}

const day = `/days/${DATE}`;
const call = (method: string, path: string, headers: Headers, body?: unknown) => {
	const merged = new Headers(headers);
	if (body !== undefined && !merged.has("Content-Type")) {
		merged.set("Content-Type", "application/json");
	}
	return app.request(`/api/v1/ai/worklog${path}`, {
		method,
		headers: merged,
		body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
	});
};
const readDay = async (headers: Headers, query = "") =>
	(await (await call("GET", `${day}${query}`, headers)).json()) as WorklogDayView;
const save = (headers: Headers, runId: string, baseToken: string | null, text: string) =>
	call("POST", `${day}/edits`, headers, { runId, baseToken, text });
const choose = (headers: Headers, runId: string, editId: string | null, baseToken: string | null) =>
	call("PUT", `${day}/standing`, headers, { runId, editId, baseToken });
const remove = (headers: Headers, editId: string, baseToken: string) =>
	call("DELETE", `${day}/edits/${editId}?baseToken=${baseToken}`, headers);
const version = (headers: Headers, runId: string, query = "") =>
	call("GET", `${day}/versions/${runId}${query}`, headers);

/** Saves through the route and returns the new edit's id and the day's token. */
async function saved(headers: Headers, runId: string, text: string, baseToken?: string | null) {
	const base = baseToken === undefined ? ((await readDay(headers)).choiceToken ?? null) : baseToken;
	const res = await save(headers, runId, base, text);
	expect(res.status).toBe(201);
	const view = (await res.json()) as WorklogDayView;
	return { editId: view.edit?.id as string, token: view.choiceToken as string, view };
}

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
const expectRefusal = async (res: Response, status: number, error: string) => {
	expect([res.status, await errorOf(res)]).toEqual([status, error]);
};

const editRows = async () => getDb().select().from(analysisWorklogEdits);

const CONSOLE_METHODS = [
	"log",
	"info",
	"warn",
	"error",
	"debug",
	"trace",
	"dir",
	"dirxml",
	"table",
	"group",
	"groupCollapsed",
	"assert",
] as const;

/** Every console method, with each argument inspected whole: an error's message, cause and parameters included. */
function captureConsole() {
	const lines: string[] = [];
	const spies = CONSOLE_METHODS.map((method) =>
		spyOn(console, method).mockImplementation((...args: unknown[]) => {
			lines.push(
				args
					.map((arg) =>
						typeof arg === "string"
							? arg
							: inspect(arg, { depth: 12, maxStringLength: null, maxArrayLength: null }),
					)
					.join(" "),
			);
		}),
	);
	return {
		lines,
		text: () => lines.join("\n"),
		/** The structured lines of one kind. */
		ofKind: (kind: string) =>
			lines
				.filter((line) => line.startsWith("{") && line.includes(`"kind":"${kind}"`))
				.map((line) => JSON.parse(line) as Record<string, unknown>),
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

/** Makes every insert or delete of an edit fail with `message`; returns how to undo it. */
async function blockEdits(on: "INSERT" | "DELETE", message: string) {
	const run = async (statement: string) => {
		if (config.dialect === "sqlite") getSqlite().exec(statement);
		else {
			const db = getDb() as unknown as { execute: (query: unknown) => Promise<unknown> };
			await db.execute(sql.raw(statement));
		}
	};
	const before = `CREATE TRIGGER tmp_block_wl_edit BEFORE ${on} ON analysis_worklog_edits`;
	if (config.dialect === "postgres") {
		await run(
			`CREATE OR REPLACE FUNCTION tmp_block_wl_edit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${message}'; END $$`,
		);
		await run(`${before} FOR EACH ROW EXECUTE FUNCTION tmp_block_wl_edit()`);
		return () => run("DROP TRIGGER tmp_block_wl_edit ON analysis_worklog_edits");
	}
	await run(`${before} BEGIN SELECT RAISE(ABORT, '${message}'); END`);
	return () => run("DROP TRIGGER tmp_block_wl_edit");
}

describe("work log versions: the golden path", () => {
	test("save, read, open the generated log, choose it, delete the edit", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const first = await saved(t.asA, runId, "My own words.", null);
		expect(first.view.edit?.text).toBe("My own words.");

		const opened = await version(t.asA, runId);
		expect(opened.status).toBe(200);
		expect(opened.headers.get("Cache-Control")).toBe("no-store");
		const generated = (await opened.json()) as WorklogVersionView;
		expect([generated.run.kind, generated.edit, generated.choiceToken]).toEqual([
			"run",
			null,
			first.token,
		]);
		const reopened = (await (
			await version(t.asA, runId, `?edit=${first.editId}`)
		).json()) as WorklogVersionView;
		expect(reopened.edit?.text).toBe("My own words.");

		await expectRefusal(await choose(t.asA, runId, null, null), 409, "worklog_version_conflict");
		const chosen = await choose(t.asA, runId, null, first.token);
		expect(chosen.status).toBe(200);
		const after = (await chosen.json()) as WorklogDayView;
		expect([after.edit, after.choiceToken === first.token]).toEqual([null, false]);

		const gone = await remove(t.asA, first.editId, after.choiceToken as string);
		expect(gone.status).toBe(200);
		expect(await editRows()).toHaveLength(0);
	});

	test("all three writes work while AI is paused", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		await setSetting(AI_KILL_SWITCH_KEY, true);
		await expectRefusal(await call("POST", `${day}/generate`, t.asA), 409, "ai_paused");
		const first = await saved(t.asA, runId, "Saved while paused.", null);
		const chosen = await choose(t.asA, runId, null, first.token);
		expect(chosen.status).toBe(200);
		const token = ((await chosen.json()) as WorklogDayView).choiceToken as string;
		expect((await remove(t.asA, first.editId, token)).status).toBe(200);
	});
});

describe("work log versions: who may", () => {
	test("every key scope is refused on all four new routes", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId, token } = await saved(t.asA, runId, "Mine.", null);
		for (const [scope, error] of [
			["manage", "human_required"],
			["observe", "insufficient_scope"],
			["ingest", "insufficient_scope"],
			["respond", "insufficient_scope"],
		] as const) {
			const key = await seedKey(`we-${scope}`, [scope], t.a.id);
			const headers = bearerHeaders(key.key);
			for (const res of [
				await version(headers, runId, `?edit=${editId}`),
				await save(headers, runId, token, "By a key."),
				await choose(headers, runId, null, token),
				await remove(headers, editId, token),
			]) {
				await expectRefusal(res, 403, error);
			}
		}
		expect((await editRows()).map((r) => r.body)).toEqual(["Mine."]);
	});

	test("a foreign origin is refused on the three writes", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId, token } = await saved(t.asA, runId, "Mine.", null);
		const foreign = new Headers(t.asA);
		foreign.set("Origin", "https://evil.example");
		// A cookie with neither an Origin nor a same-origin fetch mark is refused too.
		const bare = await cookieHeadersFor(t.a.id);
		for (const headers of [foreign, bare]) {
			await expectRefusal(await save(headers, runId, token, "Forged."), 403, "bad_origin");
			await expectRefusal(await choose(headers, runId, null, token), 403, "bad_origin");
			await expectRefusal(await remove(headers, editId, token), 403, "bad_origin");
		}
		expect((await editRows()).map((r) => r.body)).toEqual(["Mine."]);
		expect((await readDay(t.asA)).choiceToken).toBe(token);
	});

	test("an admin cannot save, choose or delete for another person", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId, token } = await saved(t.asA, runId, "Mine.", null);
		const as = `?subject=user:${t.a.id}`;
		const post = await call("POST", `${day}/edits${as}`, t.asAdmin, {
			runId,
			baseToken: token,
			text: "Admin's words.",
		});
		await expectRefusal(post, 403, "not_owner");
		const put = await call("PUT", `${day}/standing${as}`, t.asAdmin, {
			runId,
			editId: null,
			baseToken: token,
		});
		await expectRefusal(put, 403, "not_owner");
		const del = await call("DELETE", `${day}/edits/${editId}${as}&baseToken=${token}`, t.asAdmin);
		await expectRefusal(del, 403, "not_owner");
		// Without the parameter the admin acts on their own day, where none of this exists.
		await expectRefusal(await save(t.asAdmin, runId, null, "x"), 404, "worklog_version_not_found");
		await expectRefusal(
			await choose(t.asAdmin, runId, null, null),
			404,
			"worklog_version_not_found",
		);
		await expectRefusal(await remove(t.asAdmin, editId, token), 404, "worklog_version_not_found");
		expect((await editRows()).map((r) => r.body)).toEqual(["Mine."]);
		// The person's own subject, spelled out, is theirs.
		const own = await call("POST", `${day}/edits${as}`, t.asA, {
			runId,
			baseToken: token,
			text: "Still mine.",
		});
		expect(own.status).toBe(201);
	});

	test("a member cannot read another member's version", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId } = await saved(t.asA, runId, SECRET, null);
		const asked = await version(t.asB, runId, `?subject=user:${t.a.id}&edit=${editId}`);
		await expectRefusal(asked, 403, "not_owner");
		await expectRefusal(
			await version(t.asB, runId, `?edit=${editId}`),
			404,
			"worklog_version_not_found",
		);
		const list = await call("GET", `${day}/versions/${runId}?subject=user:${t.b.id}`, t.asB);
		await expectRefusal(list, 404, "worklog_version_not_found");
	});

	test("an admin with no subject gets 404 for another person's run", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId } = await saved(t.asA, runId, SECRET, null);
		for (const query of ["", `?edit=${editId}`, `?subject=user:${t.b.id}&edit=${editId}`]) {
			const res = await version(t.asAdmin, runId, query);
			const body = await res.text();
			expect([res.status, JSON.parse(body).error]).toEqual([404, "worklog_version_not_found"]);
			expect(body).not.toContain(SECRET);
		}
		// The control: naming the person, the admin reads it.
		const named = await version(t.asAdmin, runId, `?subject=user:${t.a.id}&edit=${editId}`);
		expect(named.status).toBe(200);
		const view = (await named.json()) as WorklogVersionView;
		expect([view.edit?.text, view.canEdit]).toEqual([SECRET, false]);
	});

	test("a run of another date or kind, and an edit of another run, are 404", async () => {
		const t = await team();
		const mine = await log(t.a.id);
		const newer = await log(t.a.id, { hour: 2 });
		const elsewhere = await log(t.a.id, { date: OTHER_DATE, hour: 3 });
		const report = await log(t.a.id, { hour: 4 });
		await getDb()
			.update(aiAnalysisRuns)
			.set({ kind: "report" })
			.where(eq(aiAnalysisRuns.id, report.runId));
		const { editId } = await saved(t.asA, mine.runId, "Mine.", null);
		for (const [runId, query] of [
			[elsewhere.runId, ""],
			[report.runId, ""],
			[newer.runId, `?edit=${editId}`],
			[mine.runId, "?edit=no-such-edit"],
			["no-such-run", ""],
		] as const) {
			await expectRefusal(await version(t.asA, runId, query), 404, "worklog_version_not_found");
		}
		expect((await version(t.asA, mine.runId, `?edit=${editId}`)).status).toBe(200);
	});
});

describe("work log versions: before any retention pass", () => {
	for (const [name, change] of [
		[
			"the session's owner changes",
			async (t: Awaited<ReturnType<typeof team>>, sessionId: string) =>
				app.request(`/api/v1/sessions/${sessionId}/owner`, {
					method: "PATCH",
					headers: { ...Object.fromEntries(t.asAdmin), "Content-Type": "application/json" },
					body: JSON.stringify({ ownerUserId: t.b.id }),
				}),
		],
		[
			"the session is deleted",
			async (t: Awaited<ReturnType<typeof team>>, sessionId: string) =>
				app.request(`/api/v1/sessions/${sessionId}`, { method: "DELETE", headers: t.asA }),
		],
	] as const) {
		test(`saved text never comes back after ${name}`, async () => {
			const t = await team();
			const { runId, sessionId } = await log(t.a.id);
			const { editId, token } = await saved(t.asA, runId, SECRET, null);
			const before = await (await call("GET", day, t.asA)).text();
			expect(before).toContain(SECRET);
			expect((await change(t, sessionId)).status).toBe(200);
			// No pass has run: the row is still there, and only the routes stand between it and a reader.
			expect((await editRows()).map((r) => r.body)).toEqual([SECRET]);

			const answers: Array<[string, Response, number]> = [
				["day", await call("GET", day, t.asA), 200],
				["admin day", await call("GET", `${day}?subject=user:${t.a.id}`, t.asAdmin), 200],
				["days", await call("GET", `/days?from=${DATE}&to=${DATE}`, t.asA), 200],
				["version", await version(t.asA, runId, `?edit=${editId}`), 200],
				["generated", await version(t.asA, runId), 200],
				["save", await save(t.asA, runId, token, "new text"), 409],
				["choose", await choose(t.asA, runId, editId, token), 409],
				// Last: it removes the row. Deleting stays possible, and answers with the tombstone.
				["delete", await remove(t.asA, editId, token), 200],
			];
			for (const [label, res, status] of answers) {
				const body = await res.text();
				expect([label, res.status]).toEqual([label, status]);
				expect(body).not.toContain(SECRET);
				if (label === "day") expect(JSON.parse(body).state).toBe("tombstone");
				if (label === "version") expect(JSON.parse(body).run.kind).toBe("tombstone");
				if (label === "delete") expect(JSON.parse(body).state).toBe("tombstone");
			}
			expect(await editRows()).toHaveLength(0);
		});
	}
});

describe("work log versions: deleting", () => {
	test("the edit in use, another edit, twice, and every form of baseToken", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const one = await saved(t.asA, runId, "one", null);
		const two = await saved(t.asA, runId, "two", one.token);

		for (const query of [
			"",
			"?baseToken=",
			"?baseToken=no%20spaces",
			`?baseToken=${"x".repeat(65)}`,
		]) {
			const res = await call("DELETE", `${day}/edits/${one.editId}${query}`, t.asA);
			await expectRefusal(res, 400, "invalid_body");
		}
		await expectRefusal(
			await remove(t.asA, one.editId, one.token),
			409,
			"worklog_version_conflict",
		);
		// There is a standing row, so "none" is stale.
		await expectRefusal(await remove(t.asA, one.editId, "none"), 409, "worklog_version_conflict");
		expect(await editRows()).toHaveLength(2);

		const other = await remove(t.asA, one.editId, two.token);
		const kept = (await other.json()) as WorklogDayView;
		expect([other.status, kept.edit?.text]).toEqual([200, "two"]);

		const used = await remove(t.asA, two.editId, kept.choiceToken as string);
		const after = (await used.json()) as WorklogDayView;
		expect([used.status, after.state, after.edit]).toEqual([200, "log", null]);

		await expectRefusal(
			await remove(t.asA, two.editId, after.choiceToken as string),
			404,
			"worklog_version_not_found",
		);
		expect(await editRows()).toHaveLength(0);
	});

	test('"none" deletes an edit when nobody has chosen, and pins nothing', async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const editId = await fx.insertEdit({ runId });
		const res = await remove(t.asA, editId, "none");
		expect(res.status).toBe(200);
		expect(((await res.json()) as WorklogDayView).choiceToken).toBeNull();
		expect(await editRows()).toHaveLength(0);
	});

	test("on a removed day: another log's edit goes, the hidden log's too, a purged one is 404", async () => {
		const t = await team();
		const older = await log(t.a.id);
		const newer = await log(t.a.id, { hour: 2 });
		const olderEdit = await saved(t.asA, older.runId, "older words", null);
		const second = await saved(t.asA, newer.runId, "newer words", olderEdit.token);
		const third = await saved(t.asA, newer.runId, "newer again", second.token);
		await fx.removeConsent(newer.sessionId);
		expect((await readDay(t.asA)).state).toBe("tombstone");

		const visible = await remove(t.asA, olderEdit.editId, third.token);
		const shown = (await visible.json()) as WorklogDayView;
		expect([visible.status, shown.state]).toEqual([200, "tombstone"]);

		const hidden = await remove(t.asA, second.editId, shown.choiceToken as string);
		const body = await hidden.text();
		expect([hidden.status, JSON.parse(body).state]).toEqual([200, "tombstone"]);
		expect(body).not.toMatch(/newer (words|again)/);

		const { purgeHiddenRuns } = await import("../services/ai/analysis/runs-retention.js");
		await purgeHiddenRuns();
		await expectRefusal(
			await remove(t.asA, third.editId, JSON.parse(body).choiceToken),
			404,
			"worklog_version_not_found",
		);
	});
});

describe("work log versions: the audit line", () => {
	test("each kind of write is logged, without the text or the token", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const seen = captureConsole();
		let first: Awaited<ReturnType<typeof saved>>;
		let chosenToken = "";
		try {
			first = await saved(t.asA, runId, `${SECRET}\r\nsecond line`, null);
			const chosen = await choose(t.asA, runId, null, first.token);
			chosenToken = ((await chosen.json()) as WorklogDayView).choiceToken as string;
			await remove(t.asA, first.editId, chosenToken);
		} finally {
			seen.restore();
		}
		const [savedLine] = seen.ofKind("worklog_edit_saved");
		const [chosenLine] = seen.ofKind("worklog_version_chosen");
		const [deletedLine] = seen.ofKind("worklog_edit_deleted");
		expect(savedLine).toEqual({
			kind: "worklog_edit_saved",
			level: "info",
			by: t.a.id,
			actor: "user",
			date: DATE,
			runId,
			editId: first.editId,
			version: 1,
			chars: SECRET.length + "\nsecond line".length,
			prunedEditId: null,
		});
		expect(chosenLine).toMatchObject({ date: DATE, runId, editId: null });
		expect(deletedLine).toMatchObject({
			date: DATE,
			runId,
			editId: first.editId,
			version: 1,
			wasInUse: false,
		});
		for (const line of [savedLine, chosenLine, deletedLine]) {
			const json = JSON.stringify(line);
			expect(json).not.toContain(SECRET);
			expect(json).not.toContain(first.token);
			expect(json).not.toContain(chosenToken);
		}
		// Nothing else printed the text either.
		expect(seen.text()).not.toContain(SECRET);
	});

	test("an admin's version read is logged before the read, a malformed id is not", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { editId } = await saved(t.asA, runId, SECRET, null);
		const as = `subject=user:${t.a.id}`;
		const seen = captureConsole();
		try {
			expect((await version(t.asAdmin, runId, `?${as}&edit=${editId}`)).status).toBe(200);
			await expectRefusal(
				await version(t.asAdmin, "no-such-run", `?${as}`),
				404,
				"worklog_version_not_found",
			);
			for (const [run, query] of [
				["bad_run", `?${as}`],
				[runId, `?${as}&edit=bad%20edit`],
				[runId, `?${as}&edit=`],
				["x".repeat(65), `?${as}`],
			] as const) {
				await expectRefusal(await version(t.asAdmin, run, query), 400, "invalid_body");
			}
			await call("GET", `${day}?${as}`, t.asAdmin);
			// The person's own read is not a foreign read.
			await version(t.asA, runId);
		} finally {
			seen.restore();
		}
		const reads = seen.ofKind("analysis_admin_read");
		const shared = { subject: `user:${t.a.id}`, readerSubject: `user:${t.admin.id}`, date: DATE };
		expect(reads).toHaveLength(3);
		expect(reads[0]).toMatchObject({ ...shared, runId, editId });
		expect(reads[1]).toMatchObject({ ...shared, runId: "no-such-run", editId: null });
		expect(reads[2]).toMatchObject({ ...shared, includesEdits: true });
		expect(JSON.stringify(reads)).not.toContain(SECRET);
	});
});

describe("work log versions: a failed statement never logs the text", () => {
	const expectContained = async (res: Response, seen: ReturnType<typeof captureConsole>) => {
		const body = await res.text();
		// The log first: a regression should report the leak itself, not only the status.
		expect(seen.text()).not.toContain(SECRET);
		expect(body).not.toContain(SECRET);
		expect([res.status, JSON.parse(body)]).toEqual([500, { error: "worklog_write_failed" }]);
		const [line] = seen.ofKind("worklog_write_failed");
		expect(Object.keys(line ?? {}).sort()).toEqual(["class", "code", "kind", "level"]);
		return line as Record<string, unknown>;
	};

	test("a save whose insert fails", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		// A trigger refuses the insert. On Postgres the error then carries the statement's bound parameters, so
		// the trigger says nothing itself; bun-sqlite's error carries none, so there the trigger's own message
		// stands in for what a driver could put in one.
		const dropTrigger = await blockEdits(
			"INSERT",
			config.dialect === "postgres" ? "refused" : SECRET,
		);
		try {
			// The control: the error this raises does carry the text.
			const raw = await edits
				.saveWorklogEdit({
					subject: wl.worklogSubject(t.a.id),
					date: DATE,
					runId,
					baseToken: null,
					text: SECRET,
					viewer: { userId: t.a.id, keyId: null, role: "member", mode: "team" },
				})
				.then(
					() => null,
					(error: unknown) => error,
				);
			expect(inspect(raw, { depth: 12, maxStringLength: null })).toContain(SECRET);

			const seen = captureConsole();
			try {
				const line = await expectContained(await save(t.asA, runId, null, SECRET), seen);
				expect(line.class).toEqual(expect.any(String));
				expect(line.code).toEqual(expect.stringMatching(/SQLITE_CONSTRAINT|P0001/));
				expect(seen.ofKind("worklog_edit_saved")).toHaveLength(0);
			} finally {
				seen.restore();
			}
		} finally {
			await dropTrigger();
		}
		expect(await editRows()).toHaveLength(0);
		expect((await readDay(t.asA)).choiceToken).toBeNull();
	});

	test("a choice that fails", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		edits._setWorklogEditSeamsForTest({
			afterChecks: async () => {
				throw new Error(SECRET);
			},
		});
		const seen = captureConsole();
		try {
			await expectContained(await choose(t.asA, runId, null, null), seen);
		} finally {
			seen.restore();
		}
	});

	test("a delete that fails", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const editId = await fx.insertEdit({ runId });
		const dropTrigger = await blockEdits("DELETE", SECRET);
		const seen = captureConsole();
		try {
			await expectContained(await remove(t.asA, editId, "none"), seen);
		} finally {
			seen.restore();
			await dropTrigger();
		}
		expect(await editRows()).toHaveLength(1);
	});
});

describe("work log versions: limits and input", () => {
	test("body and text size limits", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		// The largest text at its largest encoding (six bytes a unit) fits.
		const widest = await save(t.asA, runId, null, "\u0001".repeat(64_000));
		expect(widest.status).toBe(201);
		const token = ((await widest.json()) as WorklogDayView).choiceToken as string;
		await expectRefusal(
			await save(t.asA, runId, token, "x".repeat(64_001)),
			400,
			"worklog_text_too_long",
		);
		await expectRefusal(
			await save(t.asA, runId, token, "x".repeat(410 * 1024)),
			413,
			"payload_too_large",
		);
		await expectRefusal(
			await call("PUT", `${day}/standing`, t.asA, {
				runId,
				editId: "x".repeat(5_000),
				baseToken: token,
			}),
			413,
			"payload_too_large",
		);
		expect(await editRows()).toHaveLength(1);
	});

	test("strict input", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const good = { runId, baseToken: null, text: "words" };
		for (const body of [
			"not json",
			[],
			{ runId, text: "words" },
			{ ...good, extra: 1 },
			{ ...good, runId: "has space" },
			{ ...good, runId: 7 },
			{ ...good, baseToken: "x".repeat(65) },
			{ ...good, baseToken: 7 },
			{ ...good, text: "  \n\t " },
			{ ...good, text: 7 },
		]) {
			await expectRefusal(await call("POST", `${day}/edits`, t.asA, body), 400, "invalid_body");
		}
		for (const body of [
			{ runId, editId: null },
			{ runId, baseToken: null },
			{ runId, editId: null, baseToken: null, text: "x" },
			{ runId, editId: "no/slash", baseToken: null },
		]) {
			await expectRefusal(await call("PUT", `${day}/standing`, t.asA, body), 400, "invalid_body");
		}
		const plain = new Headers(t.asA);
		plain.set("Content-Type", "text/plain");
		for (const [method, path] of [
			["POST", `${day}/edits`],
			["PUT", `${day}/standing`],
		] as const) {
			await expectRefusal(await call(method, path, plain, good), 415, "unsupported_media_type");
			const bad = await call(method, path.replace(DATE, "not-a-date"), t.asA, good);
			await expectRefusal(bad, 400, "invalid_date");
		}
		await expectRefusal(
			await call("DELETE", "/days/not-a-date/edits/abc?baseToken=none", t.asA),
			400,
			"invalid_date",
		);
		await expectRefusal(
			await call("DELETE", `${day}/edits/bad_id?baseToken=none`, t.asA),
			400,
			"invalid_body",
		);
		await expectRefusal(
			await call("GET", "/days/not-a-date/versions/abc", t.asA),
			400,
			"invalid_date",
		);
		expect(await editRows()).toHaveLength(0);
	});

	test("the three writes share 30 a minute per person", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		for (let i = 0; i < 10; i++) {
			expect((await save(t.asA, runId, null, "")).status).toBe(400);
			expect((await choose(t.asA, "bad id", null, null)).status).toBe(400);
			expect((await remove(t.asA, "bad_id", "none")).status).toBe(400);
		}
		for (const res of [
			await save(t.asA, runId, null, "words"),
			await choose(t.asA, runId, null, null),
			await remove(t.asA, "abc", "none"),
		]) {
			expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
			await expectRefusal(res, 429, "rate_limited");
		}
		expect((await call("GET", day, t.asA)).status).toBe(200);
		// Another person has their own allowance.
		await expectRefusal(await choose(t.asB, runId, null, null), 404, "worklog_version_not_found");
		expect(await editRows()).toHaveLength(0);
	});

	test("the Labs flag gates the version routes", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const { setLabsFlag } = await import("../services/labs-service.js");
		await setLabsFlag("analysisReports", false);
		for (const res of [
			await version(t.asA, runId),
			await save(t.asA, runId, null, "words"),
			await choose(t.asA, runId, null, null),
			await remove(t.asA, "abc", "none"),
		]) {
			await expectRefusal(res, 409, "analysis_disabled");
		}
	});
});

describe("work log versions: every write answers with its own token", () => {
	afterEach(() => edits._setWorklogEditSeamsForTest(null));

	/** Another tab's choice of the generated log, landing after this commit and before the day is reread. */
	function anotherTabChooses(userId: string, runId: string, seen: { token?: string }) {
		edits._setWorklogEditSeamsForTest({
			afterCommit: async () => {
				edits._setWorklogEditSeamsForTest(null);
				const [row] = await getDb().select().from(analysisWorklogStanding);
				const chosen = await edits.chooseWorklogVersion({
					subject: `user:${userId}`,
					date: DATE,
					runId,
					editId: null,
					baseToken: row?.token ?? null,
					viewer: { userId, keyId: null, role: "member", mode: "team" },
				});
				seen.token = chosen.token;
			},
		});
	}

	const answer = async (res: Response) =>
		(await res.json()) as WorklogDayView & { writtenToken: string | null };

	for (const write of ["save", "choose", "delete"] as const) {
		test(`${write}: not the other tab's, so a later save on it conflicts`, async () => {
			const t = await team();
			const { runId } = await log(t.a.id);
			const first = await saved(t.asA, runId, "one", null);
			const other: { token?: string } = {};
			anotherTabChooses(t.a.id, runId, other);
			const res =
				write === "save"
					? await save(t.asA, runId, first.token, "two")
					: write === "choose"
						? await choose(t.asA, runId, first.editId, first.token)
						: await remove(t.asA, first.editId, first.token);
			const body = await answer(res);
			expect(other.token).toBeString();
			expect(body.writtenToken).toBeString();
			expect(body.writtenToken).not.toBe(other.token);
			await expectRefusal(
				await save(t.asA, runId, body.writtenToken, "three"),
				409,
				"worklog_version_conflict",
			);
		});
	}

	test("a delete that wrote no token answers null", async () => {
		const t = await team();
		const { runId } = await log(t.a.id);
		const editId = await fx.insertEdit({ runId });
		expect((await answer(await remove(t.asA, editId, "none"))).writtenToken).toBeNull();
	});
});
