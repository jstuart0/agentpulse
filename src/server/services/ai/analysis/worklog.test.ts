import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../../../db/__test_db.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { analysisConsents, analysisWorklogSettings, sessions, users } = await import(
	"../../../db/schema/index.js"
);
const { countDbCalls } = await import("../../../test-utils/db-call-counter.js");
const fx = await import("../../../test-utils/worklog-fixture.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");
const { seedLocalUser, setStoredMode } = await import("../../../test-utils/team-fixtures.js");
const wl = await import("./worklog.js");
const store = await import("./runs-store.js");
const { resolveWindowRange } = await import("./scope.js");
const { listWorklogCandidates } = await import("./consent.js");
const { disableUser } = await import("../../user-management.js");
const { dayWindow } = await import("./day-window.js");
const { toDbTimestamp } = await import("../../util/db-time.js");

// A fixed "now" far from every other suite's dates: UTC date 2033-03-10, so yesterday is 2033-03-09.
const NOW = new Date("2033-03-10T12:00:00Z");
const DAY = "2033-03-09";
const solo = { userId: null, keyId: null, role: "admin" as const, mode: "solo" as const };

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanWorklogFixture();
	await resetIdentityState();
});
afterEach(async () => {
	await fx.cleanWorklogFixture();
	await resetIdentityState();
});

async function candidatesFor(date: string, onlyOwnerUserId: string | null = null) {
	const w = dayWindow(date, "UTC");
	if (!w) throw new Error("no window");
	const range = await resolveWindowRange(new Date(w.start), new Date(w.end));
	if (!range) return [];
	return listWorklogCandidates({
		onlyOwnerUserId,
		startDb: toDbTimestamp(new Date(w.start)),
		lo: range.lo,
		hi: range.hi,
		limit: 20,
	});
}

describe("candidates", () => {
	test("candidates come from events in the window, not last activity", async () => {
		const inside = await fx.seedLogSession({ at: `${DAY} 10:00:00` });
		// Activity says yesterday, but the only event is the day before: not a candidate.
		const outside = await fx.seedLogSession({
			at: "2033-03-07 10:00:00",
			lastActivityAt: `${DAY} 11:00:00`,
		});
		const ids = (await candidatesFor(DAY)).map((c) => c.sessionId);
		expect(ids).toContain(inside);
		expect(ids).not.toContain(outside);
	});

	test("a session active yesterday and today is in yesterday's log", async () => {
		const both = await fx.seedLogSession({
			at: `${DAY} 09:00:00`,
			extraEventAt: ["2033-03-10 08:00:00"],
		});
		expect((await candidatesFor(DAY)).map((c) => c.sessionId)).toContain(both);
	});

	test("unconsented and other people's sessions are excluded", async () => {
		await setStoredMode("team");
		const mine = await seedLocalUser("wl-mine");
		const theirs = await seedLocalUser("wl-theirs");
		const own = await fx.seedLogSession({ at: `${DAY} 10:00:00`, ownerUserId: mine.id });
		const other = await fx.seedLogSession({ at: `${DAY} 10:00:00`, ownerUserId: theirs.id });
		const unconsented = await fx.seedLogSession({
			at: `${DAY} 10:00:00`,
			ownerUserId: mine.id,
			consent: false,
		});
		const ids = (await candidatesFor(DAY, mine.id)).map((c) => c.sessionId);
		expect(ids).toContain(own);
		expect(ids).not.toContain(other);
		expect(ids).not.toContain(unconsented);
	});

	test("2000 consents and no window events cost at most 3 statements", async () => {
		const base = Date.parse("2033-03-05T00:00:00Z");
		const rows = Array.from({ length: 2000 }, (_, i) => ({
			sessionId: `wl-bulk-${i}-${crypto.randomUUID().slice(0, 6)}`,
			agentType: "claude_code",
			lastActivityAt: toDbTimestamp(new Date(base + i * 1000)),
		}));
		for (let i = 0; i < rows.length; i += 400) {
			await getDb()
				.insert(sessions)
				.values(rows.slice(i, i + 400));
		}
		const granted = new Date().toISOString();
		for (let i = 0; i < rows.length; i += 400) {
			await getDb()
				.insert(analysisConsents)
				.values(
					rows.slice(i, i + 400).map((r) => ({
						sessionId: r.sessionId,
						grantedForOwnerId: null,
						grantedByUserId: null,
						grantedAt: granted,
					})),
				);
		}
		// One unrelated event inside the window so the id range resolves and the candidate statement runs.
		await fx.seedLogSession({ at: `${DAY} 10:00:00`, consent: false });
		try {
			let found: Awaited<ReturnType<typeof candidatesFor>> = [];
			const calls = await countDbCalls(async () => {
				found = await candidatesFor(DAY);
			});
			expect(calls).toBeLessThanOrEqual(3);
			expect(found.every((c) => !c.sessionId.startsWith("wl-bulk-"))).toBe(true);
		} finally {
			for (let i = 0; i < rows.length; i += 400) {
				const { inArray } = await import("drizzle-orm");
				await getDb()
					.delete(sessions)
					.where(
						inArray(
							sessions.sessionId,
							rows.slice(i, i + 400).map((r) => r.sessionId),
						),
					);
			}
		}
	});
});

describe("creating a run for a date", () => {
	test("team mode with no user id reads no one's sessions", async () => {
		const subject = await fx.enableLog();
		await fx.seedLogSession({ at: fx.stamp(DAY) });
		await (await import("../../../test-utils/team-fixtures.js")).setStoredMode("team");
		const result = await wl.enqueueWorklogRun({
			subject,
			userId: null,
			date: DAY,
			trigger: "auto",
			now: NOW,
		});
		expect(result).toEqual({ ok: true, noSessions: true });
	});

	test("manual no-session attempts count toward the five-attempt allowance", async () => {
		const subject = await fx.enableLog();
		const manual = () =>
			wl.enqueueWorklogRun({ subject, userId: null, date: DAY, trigger: "manual", now: NOW });
		for (let i = 0; i < 5; i++) expect(await manual()).toEqual({ ok: true, noSessions: true });
		await expect(manual()).rejects.toMatchObject({ code: "worklog_manual_limit" });
	});

	test("no_sessions writes one terminal row and reserves nothing", async () => {
		const subject = await fx.enableLog();
		const result = await wl.enqueueWorklogRun({
			subject,
			userId: null,
			date: DAY,
			trigger: "auto",
			now: NOW,
		});
		expect(result).toEqual({ ok: true, noSessions: true });
		// A second attempt for the same date adds nothing.
		await wl.enqueueWorklogRun({ subject, userId: null, date: DAY, trigger: "auto", now: NOW });
		const rows = await fx.runsOf(subject);
		expect(rows).toHaveLength(1);
		const [row] = rows;
		expect(row?.status).toBe("succeeded");
		expect(row?.noSessions).toBe(true);
		expect(row?.activeSubject).toBeNull();
		expect(row?.spendReserved).toBe(false);
		expect(row?.quotaReleased).toBe(true);
	});

	test("a date whose window hasn't ended is never generated, scheduled or manual", async () => {
		const subject = await fx.enableLog();
		await fx.seedLogSession({ at: "2033-03-10 09:00:00" });
		for (const trigger of ["auto", "manual"] as const) {
			await expect(
				wl.enqueueWorklogRun({ subject, userId: null, date: "2033-03-10", trigger, now: NOW }),
			).rejects.toMatchObject({ code: "worklog_date_not_allowed" });
		}
		// Not the caller's yesterday: manual refuses a finished older date too; the scheduler may take it.
		await expect(
			wl.enqueueWorklogRun({
				subject,
				userId: null,
				date: "2033-03-08",
				trigger: "manual",
				now: NOW,
			}),
		).rejects.toMatchObject({ code: "worklog_date_not_allowed" });
		expect(await fx.runsOf(subject)).toHaveLength(0);
	});

	test("the first day after a zone change picks one yesterday", async () => {
		const subject = await fx.enableLog({ at: new Date("2033-03-01T12:00:00Z") });
		// Change to Tokyo on 2033-03-05 at 22:00Z (already 03-06 in Tokyo): it applies from the next UTC date.
		const changedAt = new Date("2033-03-05T22:00:00Z");
		const settings = await wl.saveWorklogSettings(
			{ subject, userId: null, enabled: true, timezone: "Asia/Tokyo" },
			changedAt,
		);
		expect(settings.timezone).toBe("UTC");
		expect(settings.pending).toEqual({ effectiveFrom: "2033-03-06", timezone: "Asia/Tokyo" });
		// At 2033-03-06T00:00Z both clocks read 03-06: yesterday is 03-05 (cut in UTC), and only that.
		const now = new Date("2033-03-06T00:00:00Z");
		const ok = await wl.enqueueWorklogRun({
			subject,
			userId: null,
			date: "2033-03-05",
			trigger: "manual",
			now,
		});
		expect(ok).toEqual({ ok: true, noSessions: true });
		await expect(
			wl.enqueueWorklogRun({ subject, userId: null, date: "2033-03-04", trigger: "manual", now }),
		).rejects.toMatchObject({ code: "worklog_date_not_allowed" });
		const zones = await wl.readZones(subject);
		expect(zones.map((z) => z.timezone).sort()).toEqual(["Asia/Tokyo", "UTC"]);
	});
});

describe("the day view", () => {
	test("day view shows the newest run with sessions", async () => {
		const subject = await fx.enableLog();
		const s1 = await fx.seedLogSession({ at: `${DAY} 10:00:00` });
		await fx.insertRun({
			subject,
			date: DAY,
			sessionIds: [s1],
			createdAt: "2033-03-10T01:00:00.000Z",
		});
		const newest = await fx.insertRun({
			subject,
			date: DAY,
			sessionIds: [s1],
			createdAt: "2033-03-10T02:00:00.000Z",
			report: { ...fx.REPORT, overview: "Newest overview." },
		});
		const view = await wl.worklogDayView(subject, DAY, solo);
		expect(view.state).toBe("log");
		expect(view.run?.id).toBe(newest);
		expect(view.markdown).toContain("Newest overview.");
		expect(view.markdown?.startsWith(`# Work log, ${DAY}`)).toBe(true);
	});

	test("day view shows the tombstone when that run is hidden, never an older run", async () => {
		const subject = await fx.enableLog();
		const kept = await fx.seedLogSession({ at: `${DAY} 10:00:00` });
		const withdrawn = await fx.seedLogSession({ at: `${DAY} 11:00:00` });
		await fx.insertRun({
			subject,
			date: DAY,
			sessionIds: [kept],
			createdAt: "2033-03-10T01:00:00.000Z",
		});
		const newest = await fx.insertRun({
			subject,
			date: DAY,
			sessionIds: [withdrawn],
			createdAt: "2033-03-10T02:00:00.000Z",
		});
		await fx.removeConsent(withdrawn);
		const view = await wl.worklogDayView(subject, DAY, solo);
		expect(view.state).toBe("tombstone");
		expect(view.run?.kind).toBe("tombstone");
		expect(view.run?.id).toBe(newest);
		expect(view.markdown).toBeNull();
	});

	test("day view falls back to no sessions, then to no log", async () => {
		const subject = await fx.enableLog();
		expect((await wl.worklogDayView(subject, DAY, solo)).state).toBe("none");
		await fx.insertRun({ subject, date: DAY, noSessions: true });
		const empty = await wl.worklogDayView(subject, DAY, solo);
		expect(empty.state).toBe("no_sessions");
		expect(empty.markdown).toBeNull();
		const other = await wl.worklogDayView(subject, "2033-03-08", solo);
		expect(other.state).toBe("none");
	});

	test("no_sessions rows are not in the reports list", async () => {
		const subject = await fx.enableLog();
		await fx.insertRun({ subject, date: DAY, noSessions: true });
		expect(await store.listRunsForViewer(solo)).toEqual([]);
		const worklog = await store.listRunsForViewer(solo, 100, "worklog");
		expect(worklog).toHaveLength(1);
		expect(worklog[0]).toMatchObject({ runKind: "worklog", worklogDate: DAY, noSessions: true });
	});
});

describe("settings", () => {
	test("disabling a user turns the log off", async () => {
		await setStoredMode("team");
		const admin = await seedLocalUser("wl-admin", "admin");
		const member = await seedLocalUser("wl-member");
		const subject = wl.worklogSubject(member.id);
		await wl.saveWorklogSettings(
			{ subject, userId: member.id, enabled: true, timezone: "UTC" },
			NOW,
		);
		expect((await wl.getWorklogSettings(subject, NOW)).enabled).toBe(true);
		await disableUser(
			member.id,
			{},
			{ userId: admin.id, label: "user", role: "admin", mode: "team" },
		);
		expect((await wl.getWorklogSettings(subject, NOW)).enabled).toBe(false);
		const [row] = await getDb().select().from(users).where(eq(users.id, member.id));
		expect(row?.disabledAt).not.toBeNull();
	});

	test("re-enable resets enabled_on", async () => {
		const subject = wl.worklogSubject(null);
		const first = await wl.saveWorklogSettings(
			{ subject, userId: null, enabled: true, timezone: "UTC" },
			new Date("2033-03-01T12:00:00Z"),
		);
		expect(first.enabledOn).toBe("2033-03-01");
		await wl.saveWorklogSettings(
			{ subject, userId: null, enabled: false, timezone: "UTC" },
			new Date("2033-03-03T12:00:00Z"),
		);
		const kept = await getDb().select().from(analysisWorklogSettings);
		expect(kept[0]?.enabledOn).toBe("2033-03-01");
		const again = await wl.saveWorklogSettings(
			{ subject, userId: null, enabled: true, timezone: "UTC" },
			new Date("2033-03-08T12:00:00Z"),
		);
		expect(again.enabledOn).toBe("2033-03-08");
		// A date before the re-enable is never generated.
		await expect(
			wl.enqueueWorklogRun({
				subject,
				userId: null,
				date: "2033-03-05",
				trigger: "auto",
				now: NOW,
			}),
		).rejects.toMatchObject({ code: "worklog_date_not_allowed" });
	});

	test("an invalid zone is refused before anything is written", async () => {
		await expect(
			wl.saveWorklogSettings(
				{ subject: "local", userId: null, enabled: true, timezone: "Mars/Olympus" },
				NOW,
			),
		).rejects.toMatchObject({ code: "invalid_timezone" });
		expect(await getDb().select().from(analysisWorklogSettings)).toHaveLength(0);
	});
});
