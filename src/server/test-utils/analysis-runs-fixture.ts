/** Test fixture for the run store suites: seeded sessions with consent, and a run created over them. */
import { and, eq } from "drizzle-orm";
import type { AnalysisScopeSession } from "../../shared/analysis-report.js";
import { getDb } from "../db/client.js";
import { aiAnalysisQuota, aiAnalysisRuns, sessions } from "../db/schema/index.js";
import { grantConsent } from "../services/ai/analysis/consent.js";
import { createRun, subjectOf } from "../services/ai/analysis/runs-store.js";

const soloActor = {
	userId: null,
	label: "anonymous" as const,
	role: "admin" as const,
	mode: "solo" as const,
};

let counter = 0;
const seeded: string[] = [];

export async function seedConsentedSession(): Promise<string> {
	counter++;
	const sessionId = `runs-fixture-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	seeded.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType: "claude_code" });
	await grantConsent({ sessionId, expectedOwnerUserId: null, actor: soloActor });
	return sessionId;
}

export async function newRun(
	opts: {
		subject?: string;
		keyId?: string | null;
		userId?: string | null;
		sessionIds?: string[];
		now?: Date;
	} = {},
) {
	const ids = opts.sessionIds ?? [await seedConsentedSession()];
	const subject =
		opts.subject ?? subjectOf({ userId: opts.userId ?? null, keyId: opts.keyId ?? null });
	const scope: AnalysisScopeSession[] = ids.map((sessionId, i) => ({
		sessionId,
		ordinal: i + 1,
		label: `Session ${i + 1}`,
		agentType: "claude_code",
		machine: null,
		projectId: null,
	}));
	const result = await createRun({
		subject,
		requestedByUserId: opts.userId ?? null,
		requestedByKeyId: opts.keyId ?? null,
		timeFrom: "2026-12-01T00:00:00.000Z",
		timeTo: "2026-12-02T00:00:00.000Z",
		scope,
		...(opts.now ? { now: opts.now } : {}),
	});
	return { result, ids, subject };
}

export async function runRow(id: string) {
	const [row] = await getDb().select().from(aiAnalysisRuns).where(eq(aiAnalysisRuns.id, id));
	return row;
}

export async function quotaUsed(subject: string, capDate: string): Promise<number | null> {
	const [row] = await getDb()
		.select()
		.from(aiAnalysisQuota)
		.where(and(eq(aiAnalysisQuota.subject, subject), eq(aiAnalysisQuota.capDate, capDate)));
	return row ? row.used : null;
}

export async function cleanupFixture() {
	const db = getDb();
	await db.delete(aiAnalysisRuns);
	await db.delete(aiAnalysisQuota);
	for (const id of seeded.splice(0)) await db.delete(sessions).where(eq(sessions.sessionId, id));
}
