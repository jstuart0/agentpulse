/** Retention of the work log's small tables (AGEN-166). */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { cleanWorklogFixture } from "../test-utils/worklog-fixture.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { analysisWorklogSettings, analysisWorklogZones } = await import("../db/schema/index.js");
const { pruneWorklogRows } = await import("./ai/analysis/runs-retention.js");
const { seedLocalUser } = await import("../test-utils/team-fixtures.js");
const { resetIdentityState } = await import("../test-utils/identity-reset.js");

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await cleanWorklogFixture();
	await resetIdentityState();
});
afterEach(async () => {
	await cleanWorklogFixture();
	await resetIdentityState();
});

const NOW = new Date("2033-06-30T00:00:00Z");
const stamp = "2033-06-01T00:00:00.000Z";

describe("work log retention", () => {
	test("orphan settings and zone history older than the cutoff are pruned", async () => {
		const person = await seedLocalUser("wr-retain");
		const live = `user:${person.id}`;
		await getDb()
			.insert(analysisWorklogSettings)
			.values([
				{
					subject: live,
					userId: person.id,
					enabled: true,
					enabledOn: "2033-01-01",
					updatedAt: stamp,
				},
				// Its person no longer exists.
				{
					subject: "user:gone",
					userId: "gone",
					enabled: true,
					enabledOn: "2033-01-01",
					updatedAt: stamp,
				},
				// The anonymous log has no person to lose.
				{
					subject: "local",
					userId: null,
					enabled: true,
					enabledOn: "2033-01-01",
					updatedAt: stamp,
				},
			]);
		await getDb()
			.insert(analysisWorklogZones)
			.values([
				// Cutoff is 90 days before NOW: 2033-04-01. The newest row at or before it stays; older ones go.
				{ subject: live, effectiveFrom: "2033-01-01", timezone: "UTC" },
				{ subject: live, effectiveFrom: "2033-02-01", timezone: "Europe/Berlin" },
				{ subject: live, effectiveFrom: "2033-05-01", timezone: "Asia/Tokyo" },
				{ subject: "user:gone", effectiveFrom: "2033-01-01", timezone: "UTC" },
				// An orphan zone row with no settings row at all.
				{ subject: "user:stray", effectiveFrom: "2033-01-01", timezone: "UTC" },
			]);
		const removed = await pruneWorklogRows(NOW, 0);
		expect(removed).toBe(1 + 2 + 1);
		const settingsLeft = (await getDb().select().from(analysisWorklogSettings)).map(
			(r) => r.subject,
		);
		expect(settingsLeft.sort()).toEqual(["local", live].sort());
		const zonesLeft = (await getDb().select().from(analysisWorklogZones))
			.filter((z) => z.subject === live)
			.map((z) => z.effectiveFrom)
			.sort();
		expect(zonesLeft).toEqual(["2033-02-01", "2033-05-01"]);
		// A second pass finds nothing.
		expect(await pruneWorklogRows(NOW, 0)).toBe(0);
	});
});
