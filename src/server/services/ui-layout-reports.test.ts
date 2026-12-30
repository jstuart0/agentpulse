/** Layout reports (AGEN-188): the write path, the cap, counts, prune and retention, on SQLite and (under AGENTPULSE_TEST_BACKEND=postgres) Postgres. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import "../db/__test_db.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { uiLayoutCounters, uiLayoutReports, settings } = await import("../db/schema/index.js");
const svc = await import("./ui-layout-reports.js");
const { runRetentionPass } = await import("./retention-service.js");
const { toDbTimestamp } = await import("./util/db-time.js");

const DAY = 86_400_000;
const pgTest = config.dialect === "postgres" ? test : test.skip;

async function reset() {
	await getDb().delete(uiLayoutReports);
	await getDb().delete(uiLayoutCounters);
}
async function counter(name: string): Promise<number> {
	const [row] = await getDb()
		.select({ n: uiLayoutCounters.count })
		.from(uiLayoutCounters)
		.where(eq(uiLayoutCounters.name, name));
	return row?.n ?? 0;
}
async function rowCount(): Promise<number> {
	const rows = await getDb().select({ id: uiLayoutReports.identity }).from(uiLayoutReports);
	return rows.length;
}
async function fill(n: number, at = new Date()) {
	const reportedAt = toDbTimestamp(at);
	for (let i = 0; i < n; i += 1000) {
		const batch = [];
		for (let j = i; j < Math.min(n, i + 1000); j++) {
			batch.push({ identity: `fill-${j}`, layout: "current", reportedAt });
		}
		await getDb().insert(uiLayoutReports).values(batch);
	}
}

beforeAll(() => initializeDatabase());
beforeEach(reset);
afterEach(reset);
afterAll(reset);

describe("recordUiLayout", () => {
	test("one identity is one row; the later report wins", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "load" });
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "load" });
		expect(await rowCount()).toBe(1);
		expect(await svc.readUiLayoutCounts()).toEqual({
			current: 0,
			classic: 1,
			switched_to_classic: 0,
			window_days: 30,
		});
	});

	test("switched_to_classic counts only a switch to classic", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "load" });
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "switch" });
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "default_change" });
		expect(await counter("switched_to_classic")).toBe(0);
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "switch" });
		expect(await counter("switched_to_classic")).toBe(1);
	});

	test("counts are null with no reports and ignore reports older than 30 days", async () => {
		expect(await svc.readUiLayoutCounts()).toBeNull();
		const now = new Date("2033-06-30T00:00:00Z");
		await svc.recordUiLayout(
			{ identity: "old", layout: "classic", reason: "load" },
			new Date(+now - 31 * DAY),
		);
		expect(await svc.readUiLayoutCounts(now)).toBeNull();
		await svc.recordUiLayout(
			{ identity: "new", layout: "current", reason: "load" },
			new Date(+now - DAY),
		);
		expect((await svc.readUiLayoutCounts(now))?.current).toBe(1);
	});
});

describe("the 10,000-row cap", () => {
	test("at the cap a new identity is refused and counted; an existing one still refreshes", async () => {
		await fill(svc.UI_LAYOUT_REPORT_CAP);
		expect(await svc.recordUiLayout({ identity: "new", layout: "classic", reason: "load" })).toBe(
			"refused_over_cap",
		);
		expect(await counter("refused_over_cap")).toBe(1);
		expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP);
		expect(
			await svc.recordUiLayout({ identity: "fill-5", layout: "classic", reason: "load" }),
		).toBe("stored");
		expect(await counter("refused_over_cap")).toBe(1);
		const [row] = await getDb()
			.select()
			.from(uiLayoutReports)
			.where(eq(uiLayoutReports.identity, "fill-5"));
		expect(row?.layout).toBe("classic");
	});

	test("concurrent new identities at 9,999 rows admit exactly one", async () => {
		await fill(svc.UI_LAYOUT_REPORT_CAP - 1);
		const results = await Promise.all(
			["x1", "x2", "x3", "x4", "x5"].map((identity) =>
				svc.recordUiLayout({ identity, layout: "current", reason: "load" }),
			),
		);
		expect(results.filter((r) => r === "stored")).toHaveLength(1);
		expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP);
		expect(await counter("refused_over_cap")).toBe(4);
	});

	test("concurrent reports of one new identity at 9,999 rows store one row and refuse none", async () => {
		await fill(svc.UI_LAYOUT_REPORT_CAP - 1);
		const results = await Promise.all(
			[1, 2, 3].map(() =>
				svc.recordUiLayout({ identity: "same", layout: "current", reason: "load" }),
			),
		);
		expect(results).toEqual(["stored", "stored", "stored"]);
		expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP);
		expect(await counter("refused_over_cap")).toBe(0);
	});

	// Two connections: the cap lock held by one transaction blocks the other's count-and-insert until it commits.
	pgTest("the advisory lock serializes a count-and-insert on Postgres", async () => {
		await fill(svc.UI_LAYOUT_REPORT_CAP - 1);
		let release: () => void = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let locked: () => void = () => {};
		const lockTaken = new Promise<void>((r) => {
			locked = r;
		});
		const holder = getDb().transaction(async (tx) => {
			// biome-ignore lint/suspicious/noExplicitAny: Postgres-only; the SQLite transaction type has no execute
			await (tx as any).execute(sql`SELECT pg_advisory_xact_lock(${svc.UI_LAYOUT_CAP_LOCK_ID})`);
			locked();
			await held;
		});
		await lockTaken;
		let done = false;
		const writer = svc
			.recordUiLayout({ identity: "blocked", layout: "current", reason: "load" })
			.then((r) => {
				done = true;
				return r;
			});
		await new Promise((r) => setTimeout(r, 300));
		expect(done).toBe(false);
		release();
		await holder;
		expect(await writer).toBe("stored");
	});
});

describe("prune and retention", () => {
	test("deletes reports older than 30 days, in batches, and keeps the rest", async () => {
		const now = new Date("2033-06-30T00:00:00Z");
		await fill(1500, new Date(+now - 31 * DAY));
		await svc.recordUiLayout(
			{ identity: "keep", layout: "current", reason: "load" },
			new Date(+now - 29 * DAY),
		);
		expect(await svc.pruneUiLayoutReports(now)).toBe(1500);
		expect(await rowCount()).toBe(1);
	});

	test("a retention pass prunes with event retention off and reports the count", async () => {
		await getDb().delete(settings).where(eq(settings.key, "eventsRetentionDays"));
		await fill(3, new Date(Date.now() - 40 * DAY));
		const result = await runRetentionPass();
		expect(result.disabled).toBe(true);
		expect(result.uiLayoutReportsDeleted).toBe(3);
		expect(await rowCount()).toBe(0);
	});

	test("clearUiLayoutData empties both tables", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "switch" });
		await svc.clearUiLayoutData();
		expect(await rowCount()).toBe(0);
		expect(await counter("switched_to_classic")).toBe(0);
	});
});
