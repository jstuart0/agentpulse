import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../../../db/__test_db.js";
import { getDb } from "../../../db/client.js";
import { analysisWorklogSettings, analysisWorklogZones } from "../../../db/schema/index.js";

const { initializeDatabase } = await import("../../../db/client.js");
const fx = await import("../../../test-utils/analysis-runs-fixture.js");
const store = await import("./runs-store.js");
const { saveWorklogSettings } = await import("./worklog.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");
const T = await import("../../../test-utils/team-fixtures.js");

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanupFixture();
	await resetIdentityState();
});
afterEach(async () => {
	await getDb().delete(analysisWorklogZones);
	await getDb().delete(analysisWorklogSettings);
	await fx.cleanupFixture();
});

describe("the day quota follows the person's zone", () => {
	test("a run just after UTC midnight still counts on the person's local day", async () => {
		const user = await T.seedLocalUser("capday");
		const subject = `user:${user.id}`;
		const setup = new Date("2026-12-09T12:00:00Z");
		await saveWorklogSettings(
			{ subject, userId: user.id, enabled: true, timezone: "Asia/Tokyo" },
			setup,
		);
		// 23:30 UTC on the 10th is 08:30 on the 11th in Tokyo; 00:30 UTC on the 11th is 09:30 on the 11th.
		const before = new Date("2026-12-10T23:30:00Z");
		const after = new Date("2026-12-11T00:30:00Z");
		expect(await store.capDateFor(subject, before)).toBe("2026-12-11");
		expect(await store.capDateFor(subject, after)).toBe("2026-12-11");
		const first = await fx.newRun({ subject, userId: user.id, now: before });
		if (!first.result.ok) throw new Error("create failed");
		expect((await fx.runRow(first.result.id))?.capDate).toBe("2026-12-11");
		expect(await fx.quotaUsed(subject, "2026-12-11")).toBe(1);
		// A key has no zone: it stays on the UTC date.
		expect(await store.capDateFor("key:k1", before)).toBe("2026-12-10");
	});
});
