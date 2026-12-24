/** Test harness for the analysis executor suites: stub provider, consented sessions with events, a queued run. */
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { aiAnalysisQuota, aiAnalysisRuns } from "../db/schema/index.js";
import { grantConsent } from "../services/ai/analysis/consent.js";
import { _analysisBreakerForTest } from "../services/ai/analysis/executor.js";
import { createRun, subjectOf } from "../services/ai/analysis/runs-store.js";
import { readSessionMeta } from "../services/ai/analysis/scope.js";
import {
	_setAnalysisWorkerHooksForTest,
	drainAnalysisQueue,
} from "../services/ai/analysis/worker.js";
import { setLabsFlag } from "../services/labs-service.js";
import { toDbTimestamp } from "../services/util/db-time.js";
import * as H from "./summary-service-harness.js";

export { H };

const soloActor = {
	userId: null,
	label: "anonymous" as const,
	role: "admin" as const,
	mode: "solo" as const,
};

let counter = 0;

export async function resetAnalysisWorld(
	stub: ReturnType<typeof H.startStub> | null,
): Promise<void> {
	await getDb().delete(aiAnalysisRuns);
	await getDb().delete(aiAnalysisQuota);
	await H.resetWorld(stub);
	_setAnalysisWorkerHooksForTest(null);
	_analysisBreakerForTest.reset();
}

export async function enableAnalysis(): Promise<void> {
	await H.enableAi({ labsFlag: false });
	await setLabsFlag("analysisReports", true);
}

/** Sets `DISABLE_AUTH` for a test where the run's requester is the anonymous local operator. */
export function withAuthOff(): () => void {
	const previous = config.disableAuth;
	(config as Record<string, unknown>).disableAuth = true;
	return () => {
		(config as Record<string, unknown>).disableAuth = previous;
	};
}

/** A session with a prompt and an edit inside the default window, and a valid consent. */
export async function seedConsented(
	over: { ownerUserId?: string | null; actor?: Parameters<typeof grantConsent>[0]["actor"] } = {},
): Promise<{ sessionId: string; promptId: number; editId: number }> {
	counter++;
	const sessionId = `an-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	const { promptId, editId } = await H.seedActiveSession(sessionId, {
		ownerUserId: over.ownerUserId ?? null,
	});
	await grantConsent({
		sessionId,
		expectedOwnerUserId: over.ownerUserId ?? null,
		actor: over.actor ?? soloActor,
	});
	return { sessionId, promptId, editId };
}

export interface RunSeed {
	userId?: string | null;
	keyId?: string | null;
	now?: Date;
	/** The analysed window, when it isn't an hour either side of `now`. */
	window?: { from: Date; to: Date };
}

export async function queueRun(sessionIds: string[], seed: RunSeed = {}): Promise<string> {
	const meta = await readSessionMeta(sessionIds);
	const scope = sessionIds.map((sessionId, i) => ({
		sessionId,
		ordinal: i + 1,
		label: meta.get(sessionId)?.label ?? sessionId,
		agentType: meta.get(sessionId)?.agentType ?? "claude_code",
		machine: meta.get(sessionId)?.machine ?? null,
		projectId: null,
	}));
	const now = seed.now ?? new Date();
	const result = await createRun({
		subject: subjectOf({ userId: seed.userId ?? null, keyId: seed.keyId ?? null }),
		requestedByUserId: seed.userId ?? null,
		requestedByKeyId: seed.keyId ?? null,
		timeFrom: (seed.window?.from ?? new Date(now.getTime() - 3_600_000)).toISOString(),
		timeTo: (seed.window?.to ?? new Date(now.getTime() + 3_600_000)).toISOString(),
		scope,
		now,
	});
	if (!result.ok) throw new Error(`createRun refused: ${result.code}`);
	return result.id;
}

/** A valid analysis answer citing composite ids. */
export function analysisAnswer(cites: string[] = [], over: Record<string, unknown> = {}): string {
	return JSON.stringify({
		overview: "Two sessions worked on the uploader.",
		accomplishments: [
			{ summary: "Edited the uploader", evidence: cites, verification: "record_verified" },
		],
		validations: [],
		unfinished: [],
		decisions: [],
		...over,
	});
}

export async function runRow(id: string) {
	const [row] = await getDb().select().from(aiAnalysisRuns).where(eq(aiAnalysisRuns.id, id));
	return row;
}

export async function drain(): Promise<void> {
	await drainAnalysisQueue();
}

export const windowOf = (now = new Date()) => ({
	from: toDbTimestamp(new Date(now.getTime() - 3_600_000)),
	to: toDbTimestamp(new Date(now.getTime() + 3_600_000)),
});
