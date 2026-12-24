import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../../../db/__test_db.js";
import { getDb } from "../../../db/client.js";
import { aiAnalysisRunSessions, aiAnalysisRuns } from "../../../db/schema/index.js";

const { initializeDatabase } = await import("../../../db/client.js");
const fx = await import("../../../test-utils/analysis-runs-fixture.js");
const consent = await import("./consent.js");

beforeAll(() => initializeDatabase());
beforeEach(() => fx.cleanupFixture());
afterEach(() => fx.cleanupFixture());

describe("withdrawal is not capped", () => {
	test("a session in more runs than one batch loses every report, and queued ones release their slot", async () => {
		const sessionId = await fx.seedConsentedSession();
		const stamp = new Date().toISOString();
		const total = 1100;
		const rows = Array.from({ length: total }, (_, i) => ({
			id: `0-wd-${String(i).padStart(5, "0")}`,
			status: "succeeded",
			subject: `user:wd-${i}`,
			capDate: "2026-12-01",
			timeFrom: "2026-12-01T00:00:00.000Z",
			timeTo: "2026-12-02T00:00:00.000Z",
			createdAt: stamp,
			updatedAt: stamp,
			report: { overview: "x" },
			scopeSessions: [],
		}));
		for (let i = 0; i < rows.length; i += 200) {
			await getDb()
				.insert(aiAnalysisRuns)
				.values(rows.slice(i, i + 200) as never);
		}
		for (let i = 0; i < rows.length; i += 200) {
			await getDb()
				.insert(aiAnalysisRunSessions)
				.values(
					rows.slice(i, i + 200).map((r) => ({ runId: r.id, sessionId, ordinal: 1 })) as never,
				);
		}
		// One queued run past the first batch, holding the person's slot.
		const { result } = await fx.newRun({ sessionIds: [sessionId], userId: "wd-queued" });
		expect(result.ok).toBe(true);

		await consent.withdrawConsent(sessionId);

		const left = await getDb().select().from(aiAnalysisRuns);
		const unpurged = left.filter(
			(r) => r.id.startsWith("0-wd-") && r.report !== null && r.status === "succeeded",
		);
		expect(unpurged.length).toBe(0);
		const queued = left.find((r) => r.id === (result.ok ? result.id : ""));
		expect(queued?.status).toBe("cancelled");
		expect(queued?.activeSubject).toBeNull();
	});
});
