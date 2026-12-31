/** Layout reports (AGEN-188): the write path, the cap, counts, prune and retention, on SQLite and (under AGENTPULSE_TEST_BACKEND=postgres) Postgres. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import postgres from "postgres";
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

describe("recordUiLayout: session list", () => {
	test("stored for Current, cleared when the identity reports Classic, null when not said", async () => {
		const list = async (id: string) =>
			(await getDb().select().from(uiLayoutReports).where(eq(uiLayoutReports.identity, id)))[0]
				?.sessionList;
		await svc.recordUiLayout({
			identity: "a",
			layout: "current",
			reason: "load",
			sessionList: "tree",
		});
		expect(await list("a")).toBe("tree");
		await svc.recordUiLayout({
			identity: "a",
			layout: "classic",
			reason: "switch",
			sessionList: "tree",
		});
		expect(await list("a")).toBeNull();
		await svc.recordUiLayout({ identity: "b", layout: "current", reason: "load" });
		expect(await list("b")).toBeNull();
	});
});

describe("recordUiLayout", () => {
	test("one identity is one row; the later report wins", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "load" });
		await svc.recordUiLayout({ identity: "a", layout: "classic", reason: "load" });
		expect(await rowCount()).toBe(1);
		expect(await svc.readUiLayoutCounts()).toEqual({
			current: 0,
			classic: 1,
			switched_to_classic: 0,
			list_status: 0,
			list_tree: 0,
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

	// A raw second connection plays "transaction one": it has already done step 1 (the UPDATE, 0 rows), holds
	// the cap lock and has inserted its identity, uncommitted. recordUiLayout then runs as transaction two and
	// parks on the lock (seen in pg_locks, no sleeps); only then does one commit.
	async function behindHeldCapLock<T>(
		holderIdentity: string,
		start: () => Promise<T>,
		whileParked?: () => Promise<void>,
	): Promise<T> {
		const url = process.env.DATABASE_URL ?? "";
		const holder = postgres(url, { max: 1, idle_timeout: 5, onnotice: () => {} });
		const monitor = postgres(url, { max: 1, idle_timeout: 5, onnotice: () => {} });
		try {
			await holder.unsafe("BEGIN");
			const updated = await holder.unsafe(
				"UPDATE ui_layout_reports SET layout = 'current' WHERE identity = $1 RETURNING identity",
				[holderIdentity],
			);
			expect(updated).toHaveLength(0);
			await holder.unsafe("SELECT pg_advisory_xact_lock($1)", [svc.UI_LAYOUT_CAP_LOCK_ID]);
			const [{ n }] = (await holder.unsafe(
				"SELECT count(*)::int AS n FROM ui_layout_reports",
			)) as Array<{
				n: number;
			}>;
			expect(n).toBe(svc.UI_LAYOUT_REPORT_CAP - 1);
			await holder.unsafe(
				"INSERT INTO ui_layout_reports (identity, layout, reported_at) VALUES ($1, 'current', $2)",
				[holderIdentity, toDbTimestamp(new Date())],
			);

			let settled = false;
			const second = start().finally(() => {
				settled = true;
			});
			const deadline = Date.now() + 30_000;
			for (;;) {
				const [{ waiting }] = (await monitor.unsafe(
					"SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND locktype = 'advisory'",
				)) as Array<{ waiting: number }>;
				if (waiting >= 1) break;
				if (settled) throw new Error("the second transaction finished while the lock was held");
				if (Date.now() > deadline)
					throw new Error("the second transaction never waited for the lock");
			}
			expect(settled).toBe(false);
			await whileParked?.();
			await holder.unsafe("COMMIT");
			return await second;
		} finally {
			await holder.unsafe("ROLLBACK").catch(() => {});
			await holder.end({ timeout: 1 });
			await monitor.end({ timeout: 1 });
		}
	}

	pgTest(
		"a waiter for the same identity another transaction just inserted refreshes it and is not refused",
		async () => {
			await fill(svc.UI_LAYOUT_REPORT_CAP - 1);
			const result = await behindHeldCapLock("X", () =>
				svc.recordUiLayout({ identity: "X", layout: "classic", reason: "load" }),
			);
			expect(result).toBe("stored");
			const [row] = await getDb()
				.select()
				.from(uiLayoutReports)
				.where(eq(uiLayoutReports.identity, "X"));
			expect(row?.layout).toBe("classic");
			expect(await counter("refused_over_cap")).toBe(0);
			expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP);
		},
	);

	pgTest(
		"a waiter for a different new identity finds the cap reached and is refused and counted",
		async () => {
			await fill(svc.UI_LAYOUT_REPORT_CAP - 1);
			const result = await behindHeldCapLock("X", () =>
				svc.recordUiLayout({ identity: "Y", layout: "classic", reason: "load" }),
			);
			expect(result).toBe("refused_over_cap");
			expect(await counter("refused_over_cap")).toBe(1);
			expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP);
			const rows = await getDb()
				.select()
				.from(uiLayoutReports)
				.where(eq(uiLayoutReports.identity, "Y"));
			expect(rows).toHaveLength(0);
		},
	);
});

describe("a table already over the cap (10,003 rows)", () => {
	test("an existing identity refreshes, a new one is refused, and only the new one moves the counter", async () => {
		await fill(svc.UI_LAYOUT_REPORT_CAP + 3);
		expect(
			await svc.recordUiLayout({ identity: "fill-7", layout: "classic", reason: "load" }),
		).toBe("stored");
		expect(await counter("refused_over_cap")).toBe(0);
		expect(await svc.recordUiLayout({ identity: "fresh", layout: "classic", reason: "load" })).toBe(
			"refused_over_cap",
		);
		expect(await counter("refused_over_cap")).toBe(1);
		expect(await rowCount()).toBe(svc.UI_LAYOUT_REPORT_CAP + 3);
		const [row] = await getDb()
			.select()
			.from(uiLayoutReports)
			.where(eq(uiLayoutReports.identity, "fill-7"));
		expect(row?.layout).toBe("classic");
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
