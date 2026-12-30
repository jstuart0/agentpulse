/**
 * Ordered races over saved work-log versions (AGEN-166). Each names its order: a plain `Promise.all` can pass
 * without the two ever overlapping. The lock cases need Postgres, where two connections really run at once; on
 * SQLite a transaction holds the one connection, so there both sequential orders are checked instead.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import "../../../db/__test_db.js";
import { describePostgresOnly, isPostgresTest } from "../../../test-utils/backend.js";
import { resetIdentityState } from "../../../test-utils/identity-reset.js";
import { clearInstanceSettings, seedLocalUser } from "../../../test-utils/team-fixtures.js";
import * as fx from "../../../test-utils/worklog-fixture.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { aiAnalysisRuns, analysisWorklogEdits, analysisWorklogStanding, sessions } = await import(
	"../../../db/schema/index.js"
);
const { executeRows } = await import("../../../db/sql-helpers.js");
const consent = await import("./consent.js");
const edits = await import("./worklog-edits.js");
const wl = await import("./worklog.js");
const { runRetentionPass } = await import("../../retention-service.js");

const DATE = "2033-03-09";
const SENTINEL = "SENTINEL-EDIT-TEXT";
const solo = { userId: null, keyId: null, role: "admin" as const, mode: "solo" as const };

/** Armed by a test: runs inside the withdrawal's transaction, after the run store's purge. */
let holdWithdrawal: (() => Promise<void>) | null = null;
consent.registerConsentWithdrawalHook(async () => {
	await holdWithdrawal?.();
});

beforeAll(() => initializeDatabase());
async function reset() {
	holdWithdrawal = null;
	edits._setWorklogEditSeamsForTest(null);
	await fx.cleanWorklogFixture();
	await resetIdentityState();
	await clearInstanceSettings();
}
beforeEach(reset);
afterEach(reset);

async function log(createdAt = "2033-03-10T01:00:00.000Z") {
	const sessionId = await fx.seedLogSession({ at: fx.stamp(DATE) });
	const runId = await fx.insertRun({
		subject: "local",
		date: DATE,
		sessionIds: [sessionId],
		createdAt,
	});
	return { runId, sessionId };
}

const input = (runId: string, baseToken: string | null) => ({
	subject: "local",
	date: DATE,
	runId,
	baseToken,
	viewer: solo,
});
const save = (runId: string, baseToken: string | null, text = SENTINEL) =>
	edits.saveWorklogEdit({ ...input(runId, baseToken), text });
const remove = (editId: string, baseToken: string | null) =>
	edits.deleteWorklogEdit({ subject: "local", date: DATE, editId, baseToken });

const editRows = () => getDb().select().from(analysisWorklogEdits);
const standingRows = () => getDb().select().from(analysisWorklogStanding);
const counterOf = async (runId: string) =>
	(
		await getDb()
			.select({ n: aiAnalysisRuns.lastEditVersion })
			.from(aiAnalysisRuns)
			.where(eq(aiAnalysisRuns.id, runId))
	)[0]?.n;

/** "ok", or the refusal code. Any other error fails the test. */
const outcome = (promise: Promise<unknown>) =>
	promise.then(
		() => "ok",
		(error: unknown) => {
			if (error instanceof wl.WorklogError) return error.code as string;
			throw error;
		},
	);

/** A promise that says whether it has finished. */
function tracked<T>(promise: Promise<T>) {
	const state = { done: false, promise };
	const settle = () => {
		state.done = true;
	};
	promise.then(settle, settle);
	return state;
}

/** A point one side waits at until the test opens it. */
function gate(arrivalsNeeded = 1) {
	let arrivals = 0;
	let announce!: () => void;
	let open!: () => void;
	const reached = new Promise<void>((resolve) => {
		announce = resolve;
	});
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	const pause = async () => {
		if (++arrivals === arrivalsNeeded) announce();
		await opened;
	};
	return { pause, reached, open };
}

/** Waits until Postgres reports a statement of this database waiting on a lock. */
async function untilBlocked(): Promise<void> {
	for (let i = 0; i < 300; i++) {
		const [row] = await executeRows<{ n: unknown }>(
			getDb(),
			sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
		);
		if (Number(row?.n ?? 0) > 0) return;
		await Bun.sleep(10);
	}
	throw new Error("nothing ever waited on a lock");
}

describe("save against withdrawal, both orders in turn", () => {
	test("save then withdraw leaves no edit", async () => {
		const r1 = await log();
		await save(r1.runId, null);
		await consent.withdrawConsent(r1.sessionId);
		expect(await editRows()).toEqual([]);
	});

	test("withdraw then save is refused and leaves no edit", async () => {
		const r1 = await log();
		await consent.withdrawConsent(r1.sessionId);
		expect(await outcome(save(r1.runId, null))).toBe("worklog_version_gone");
		expect(await editRows()).toEqual([]);
		expect(await standingRows()).toEqual([]);
	});
});

describePostgresOnly("the run lock, on Postgres", () => {
	for (const kind of ["save", "choice"] as const) {
		test(`a ${kind} that starts while a withdrawal is uncommitted waits, then is refused`, async () => {
			const r1 = await log();
			const purged = gate();
			holdWithdrawal = purged.pause;
			const withdrawal = consent.withdrawConsent(r1.sessionId);
			await purged.reached;
			const writing = tracked(
				outcome(
					kind === "save"
						? save(r1.runId, null)
						: edits.chooseWorklogVersion({ ...input(r1.runId, null), editId: null }),
				),
			);
			try {
				await Promise.race([writing.promise, untilBlocked()]);
				expect(writing.done).toBe(false);
			} finally {
				purged.open();
			}
			await withdrawal;
			expect(await writing.promise).toBe("worklog_version_gone");
			expect(await editRows()).toEqual([]);
			expect(await standingRows()).toEqual([]);
		});
	}

	test("a withdrawal that starts while a save holds the lock waits, then deletes its edit", async () => {
		const r1 = await log();
		const locked = gate();
		edits._setWorklogEditSeamsForTest({ afterChecks: locked.pause });
		const saving = outcome(save(r1.runId, null));
		await locked.reached;
		const withdrawal = tracked(consent.withdrawConsent(r1.sessionId));
		try {
			await untilBlocked();
			expect(withdrawal.done).toBe(false);
		} finally {
			locked.open();
		}
		expect(await saving).toBe("ok");
		await withdrawal.promise;
		expect(await editRows()).toEqual([]);
	});
});

describe("compare-and-swap between two logs of one date", () => {
	/** Two saves on different runs, so no run lock orders them. On Postgres both pass their checks first. */
	async function together(first: () => Promise<unknown>, second: () => Promise<unknown>) {
		const both = gate(2);
		if (isPostgresTest) edits._setWorklogEditSeamsForTest({ afterChecks: both.pause });
		const results = Promise.all([outcome(first()), outcome(second())]);
		if (isPostgresTest) {
			await both.reached;
			both.open();
		}
		const settled = await results;
		edits._setWorklogEditSeamsForTest(null);
		return settled;
	}

	test("two first saves, then two later saves: one wins and the loser uses nothing", async () => {
		const r1 = await log("2033-03-10T01:00:00.000Z");
		const r2 = await log("2033-03-10T02:00:00.000Z");
		const first = await together(
			() => save(r1.runId, null),
			() => save(r2.runId, null),
		);
		expect([...first].sort()).toEqual(["ok", "worklog_version_conflict"]);
		expect(await editRows()).toHaveLength(1);
		const loser = first[0] === "ok" ? r2 : r1;
		expect(await counterOf(loser.runId)).toBe(0);

		const token = (await standingRows())[0]?.token as string;
		const counters = [await counterOf(r1.runId), await counterOf(r2.runId)];
		const later = await together(
			() => save(r1.runId, token),
			() => save(r2.runId, token),
		);
		expect([...later].sort()).toEqual(["ok", "worklog_version_conflict"]);
		expect(await editRows()).toHaveLength(2);
		const lost = later[0] === "ok" ? 1 : 0;
		expect(await counterOf([r1, r2][lost]?.runId as string)).toBe(counters[lost] as number);
		expect(await standingRows()).toHaveLength(1);
	});

	test("a token is never used again, even after its row went with its run", async () => {
		const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
		const r1 = await log(old);
		await fx.backdateConsent(r1.sessionId, new Date(Date.parse(old) - 1000).toISOString());
		const r2 = await log("2033-03-10T02:00:00.000Z");
		const stale = (await edits.chooseWorklogVersion({ ...input(r1.runId, null), editId: null }))
			.token;
		await runRetentionPass();
		expect(await standingRows()).toEqual([]);
		const other = await save(r2.runId, null, "Theirs.");
		expect(await outcome(save(r2.runId, stale, "Late."))).toBe("worklog_version_conflict");
		expect(await editRows()).toHaveLength(1);
		expect((await standingRows())[0]).toMatchObject({ token: other.token, editId: other.editId });
		expect(await counterOf(r2.runId)).toBe(1);
	});
});

/** Every way to read the day or the version, for the sentinel. */
async function readAll(runId: string, editId: string) {
	return [
		await wl.worklogDayView("local", DATE, solo),
		await wl.worklogVersionView("local", DATE, runId, editId, solo),
		await wl.listWorklogDays("local", DATE, DATE, solo),
	];
}

const losses = {
	"an owner change": async (sessionId: string) => {
		const next = await seedLocalUser(`wler-${crypto.randomUUID().slice(0, 6)}`);
		await getDb()
			.update(sessions)
			.set({ ownerUserId: next.id })
			.where(eq(sessions.sessionId, sessionId));
	},
	"a session delete": async (sessionId: string) => {
		await getDb().delete(sessions).where(eq(sessions.sessionId, sessionId));
	},
};

describe("a session lost between the visibility check and the text read", () => {
	for (const [name, lose] of Object.entries(losses)) {
		for (const read of ["day", "version"] as const) {
			test(`${name} there gives a tombstone without the text, for the ${read} view`, async () => {
				const r1 = await log();
				const saved = await save(r1.runId, null);
				expect(JSON.stringify(await readAll(r1.runId, saved.editId))).toContain(SENTINEL);
				let reached = 0;
				edits._setWorklogEditSeamsForTest({
					beforeTextRead: async () => {
						reached++;
						await lose(r1.sessionId);
					},
				});
				const view =
					read === "day"
						? await wl.worklogDayView("local", DATE, solo)
						: await wl.worklogVersionView("local", DATE, r1.runId, saved.editId, solo);
				expect(reached).toBe(1);
				expect(view.run?.kind).toBe("tombstone");
				expect(view.markdown).toBeNull();
				expect(view.draftText).toBeNull();
				expect(view.edit).toBeNull();
				expect(JSON.stringify(view)).not.toContain(SENTINEL);
				// The edit is still stored: only the read's own condition kept it back.
				expect(await editRows()).toHaveLength(1);
			});
		}
	}
});

describe("save against an owner change (no run lock)", () => {
	const change = losses["an owner change"];

	async function goneEverywhere(runId: string, editId: string) {
		expect(JSON.stringify(await readAll(runId, editId))).not.toContain(SENTINEL);
		await runRetentionPass();
		expect(await editRows()).toEqual([]);
	}

	test("save then change: hidden at once, deleted by the next pass", async () => {
		const r1 = await log();
		const saved = await save(r1.runId, null);
		await change(r1.sessionId);
		expect(await editRows()).toHaveLength(1);
		await goneEverywhere(r1.runId, saved.editId);
	});

	test("change then save: refused", async () => {
		const r1 = await log();
		await change(r1.sessionId);
		expect(await outcome(save(r1.runId, null))).toBe("worklog_version_gone");
		expect(await editRows()).toEqual([]);
	});

	test.skipIf(!isPostgresTest)(
		"a change committed after the save's consent check is hidden at once",
		async () => {
			const r1 = await log();
			edits._setWorklogEditSeamsForTest({ afterChecks: () => change(r1.sessionId) });
			const saved = await save(r1.runId, null);
			edits._setWorklogEditSeamsForTest(null);
			expect(JSON.stringify(saved)).not.toContain(SENTINEL);
			expect(await editRows()).toHaveLength(1);
			await goneEverywhere(r1.runId, saved.editId);
		},
	);
});

describe("delete against another write", () => {
	async function oneSaved() {
		const r1 = await log();
		const saved = await save(r1.runId, null);
		return { r1, ...saved };
	}
	const choose = (runId: string, editId: string, baseToken: string) =>
		edits.chooseWorklogVersion({ ...input(runId, baseToken), editId });

	/** The row never names an edit that isn't there. */
	async function standingIsSound() {
		const named = (await standingRows())[0]?.editId;
		if (named) expect((await editRows()).map((e) => e.id)).toContain(named);
	}

	test("delete against choose of the same edit: exactly one wins", async () => {
		const { r1, editId, token } = await oneSaved();
		const results = await Promise.all([
			outcome(remove(editId, token)),
			outcome(choose(r1.runId, editId, token)),
		]);
		expect(results.filter((r) => r === "ok")).toHaveLength(1);
		for (const refused of results.filter((r) => r !== "ok")) {
			expect(["worklog_version_conflict", "worklog_version_not_found"]).toContain(refused);
		}
		await standingIsSound();
	});

	test("choose first, then delete with the old token: conflict", async () => {
		const { r1, editId, token } = await oneSaved();
		await choose(r1.runId, editId, token);
		expect(await outcome(remove(editId, token))).toBe("worklog_version_conflict");
		await standingIsSound();
		expect(await editRows()).toHaveLength(1);
	});

	test("delete first, then choose it: not found", async () => {
		const { r1, editId, token } = await oneSaved();
		const gone = await remove(editId, token);
		expect(await outcome(choose(r1.runId, editId, gone.token as string))).toBe(
			"worklog_version_not_found",
		);
	});

	test("two deletes of one edit: one deletes, the other finds nothing", async () => {
		const { editId, token } = await oneSaved();
		const results = await Promise.all([
			outcome(remove(editId, token)),
			outcome(remove(editId, token)),
		]);
		expect([...results].sort()).toEqual(["ok", "worklog_version_not_found"]);
		expect(await editRows()).toEqual([]);
		await standingIsSound();
	});
});
