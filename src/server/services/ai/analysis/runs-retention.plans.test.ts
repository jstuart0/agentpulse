/**
 * Plans of the retention and quota statements (AGEN-165/166, review batch): the hidden-run purge reads the partial
 * index of unpurged finished runs, the quota prune finds a subject's runs by (subject, cap_date), and the day's spend
 * is read through the updated_at index. Fast: a plan is read, nothing is timed.
 */
import { beforeAll, expect, test } from "bun:test";
import "../../../db/__test_db.js";
import { describeSqliteOnly } from "../../../test-utils/backend.js";

const { initializeDatabase, getSqlite } = await import("../../../db/client.js");
const retention = await import("./runs-retention.js");
const executor = await import("./executor.js");
const { sql } = await import("drizzle-orm");
const { getDb } = await import("../../../db/client.js");
const { aiAnalysisRuns } = await import("../../../db/schema/index.js");

beforeAll(() => initializeDatabase());

function planOf(query: { toSQL(): { sql: string; params: unknown[] } }): string {
	const { sql: text, params } = query.toSQL();
	const rows = getSqlite()
		.query(`EXPLAIN QUERY PLAN ${text}`)
		.all(...(params as Array<string | number | null>)) as Array<{ detail: string }>;
	return rows.map((r) => r.detail).join(" | ");
}

describeSqliteOnly("on SQLite", () => {
	test("the hidden-run purge reads the partial index of unpurged finished runs", () => {
		expect(planOf(retention.hiddenCandidatesQuery(500))).toContain("idx_ai_analysis_runs_unpurged");
	});

	test("the day's spend reads the updated_at index", () => {
		expect(planOf(executor.todaysAnalysisQuery())).toContain("idx_ai_analysis_runs_updated");
	});

	test("the quota prune looks a subject's runs up by subject and cap day", () => {
		const probe = getDb()
			.select({ id: aiAnalysisRuns.id })
			.from(aiAnalysisRuns)
			.where(
				sql`${aiAnalysisRuns.subject} = 'user:x' AND ${aiAnalysisRuns.capDate} = '2030-01-01' AND ${aiAnalysisRuns.status} IN ('queued', 'running')`,
			);
		expect(planOf(probe)).toContain("idx_ai_analysis_runs_subject_cap_date");
	});
});
