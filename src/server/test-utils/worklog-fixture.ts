/** Test fixture for the work-log suites (AGEN-166): consented sessions with events on a date, and finished runs. */
import { eq, inArray } from "drizzle-orm";
import type { AnalysisReport } from "../../shared/analysis-report.js";
import { getDb } from "../db/client.js";
import {
	events,
	aiAnalysisQuota,
	aiAnalysisRunSessions,
	aiAnalysisRuns,
	analysisConsents,
	analysisWorklogEdits,
	analysisWorklogSettings,
	analysisWorklogStanding,
	analysisWorklogZones,
	sessions,
} from "../db/schema/index.js";
import { grantConsent } from "../services/ai/analysis/consent.js";
import { saveWorklogSettings, worklogSubject } from "../services/ai/analysis/worklog.js";
import { toDbTimestamp } from "../services/util/db-time.js";

const soloActor = {
	userId: null,
	label: "anonymous" as const,
	role: "admin" as const,
	mode: "solo" as const,
};

let counter = 0;
const seeded: string[] = [];

export interface SeedLogSession {
	/** `YYYY-MM-DD HH:MM:SS` of the event, UTC. */
	at: string;
	/** Defaults to the event time; set to put activity somewhere the events aren't. */
	lastActivityAt?: string;
	ownerUserId?: string | null;
	consent?: boolean;
	extraEventAt?: string[];
}

export async function seedLogSession(opts: SeedLogSession): Promise<string> {
	counter++;
	const sessionId = `wl-${counter}-${crypto.randomUUID().slice(0, 6)}`;
	seeded.push(sessionId);
	const times = [opts.at, ...(opts.extraEventAt ?? [])];
	const last = opts.lastActivityAt ?? [...times].sort().at(-1) ?? opts.at;
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			agentType: "claude_code",
			displayName: `log session ${counter}`,
			status: "active",
			ownerUserId: opts.ownerUserId ?? null,
			lastActivityAt: last,
		});
	await getDb()
		.insert(events)
		.values(
			times.map((createdAt) => ({
				sessionId,
				eventType: "UserPromptSubmit",
				category: "prompt",
				content: "Work on the thing.",
				rawPayload: {},
				createdAt,
			})),
		);
	if (opts.consent !== false) {
		await grantConsent({
			sessionId,
			expectedOwnerUserId: opts.ownerUserId ?? null,
			actor: opts.ownerUserId
				? {
						userId: opts.ownerUserId,
						label: "user" as const,
						role: "member" as const,
						mode: "team" as const,
					}
				: soloActor,
		});
	}
	return sessionId;
}

/** Turns the log on for a subject at `at`, in `timezone`. */
export async function enableLog(
	opts: { userId?: string | null; timezone?: string; at?: Date } = {},
): Promise<string> {
	const userId = opts.userId ?? null;
	const subject = worklogSubject(userId);
	await saveWorklogSettings(
		{ subject, userId, enabled: true, timezone: opts.timezone ?? "UTC" },
		opts.at ?? new Date("2033-03-01T12:00:00Z"),
	);
	return subject;
}

export const REPORT: AnalysisReport = {
	overview: "Worked on the uploader.",
	accomplishments: [
		{ summary: "Edited the uploader", evidence: [], verification: "record_verified" },
	],
	validations: [],
	unfinished: [],
	decisions: [],
};

export interface InsertRun {
	subject: string;
	userId?: string | null;
	date: string;
	status?: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	noSessions?: boolean;
	errorCode?: string | null;
	sessionIds?: string[];
	createdAt?: string;
	scheduleKey?: string | null;
	priority?: number;
	completedAt?: string | null;
	report?: AnalysisReport | null;
	purged?: boolean;
	activeSubject?: boolean;
	timezone?: string;
}

/** A work-log run row exactly as the store would leave it, without going through the executor. */
export async function insertRun(opts: InsertRun): Promise<string> {
	const id = crypto.randomUUID();
	const status = opts.status ?? "succeeded";
	const stamp = opts.createdAt ?? new Date().toISOString();
	const ids = opts.sessionIds ?? [];
	await getDb()
		.insert(aiAnalysisRuns)
		.values({
			id,
			status,
			requestedByUserId: opts.userId ?? null,
			requestedByKeyId: null,
			subject: opts.subject,
			capDate: stamp.slice(0, 10),
			activeSubject: opts.activeSubject ? opts.subject : null,
			quotaReleased: true,
			timeFrom: `${opts.date}T00:00:00.000Z`,
			timeTo: `${opts.date}T23:59:59.000Z`,
			lastErrorCode: opts.errorCode ?? null,
			completedAt:
				opts.completedAt === undefined
					? status === "succeeded" || status === "failed"
						? stamp
						: null
					: opts.completedAt,
			createdAt: stamp,
			updatedAt: stamp,
			scopeSessions: ids.map((sessionId, i) => ({
				sessionId,
				ordinal: i + 1,
				label: sessionId,
				agentType: "claude_code",
				machine: null,
				projectId: null,
			})),
			excludedSessionIds: [],
			report:
				opts.report === undefined
					? status === "succeeded" && !opts.noSessions
						? REPORT
						: null
					: opts.report,
			kind: "worklog",
			worklogDate: opts.date,
			worklogTimezone: opts.timezone ?? "UTC",
			noSessions: opts.noSessions ?? false,
			scheduleKey:
				opts.scheduleKey === undefined
					? `worklog:${opts.subject}:${opts.date}:fixture:${id}`
					: opts.scheduleKey,
			priority: opts.priority ?? 1,
			...(opts.purged ? { purgedAt: stamp, purgedReason: "retention" } : {}),
		});
	if (ids.length > 0) {
		await getDb()
			.insert(aiAnalysisRunSessions)
			.values(
				ids.map((sessionId, i) => ({ runId: id, sessionId, ordinal: i + 1, included: true })),
			);
	}
	return id;
}

/** A saved edit of a run, inserted directly. */
export async function insertEdit(opts: {
	runId: string;
	version?: number;
	body?: string;
}): Promise<string> {
	const id = crypto.randomUUID();
	await getDb()
		.insert(analysisWorklogEdits)
		.values({
			id,
			runId: opts.runId,
			version: opts.version ?? 1,
			body: opts.body ?? "Edited text.",
			createdAt: new Date().toISOString(),
		});
	return id;
}

/** The chosen version of a date; `editId` null means the generated log. */
export async function setStanding(opts: {
	subject: string;
	date: string;
	runId: string;
	editId: string | null;
}): Promise<string> {
	const token = crypto.randomUUID();
	await getDb().insert(analysisWorklogStanding).values({
		subject: opts.subject,
		worklogDate: opts.date,
		runId: opts.runId,
		editId: opts.editId,
		token,
		updatedAt: new Date().toISOString(),
	});
	return token;
}

/** Dates a session's consent before a run that is being made old, so that the run isn't hidden. */
export async function backdateConsent(sessionId: string, grantedAt: string): Promise<void> {
	await getDb()
		.update(analysisConsents)
		.set({ grantedAt })
		.where(eq(analysisConsents.sessionId, sessionId));
}

export async function removeConsent(sessionId: string): Promise<void> {
	await getDb().delete(analysisConsents).where(eq(analysisConsents.sessionId, sessionId));
}

export async function runsOf(subject: string) {
	return getDb().select().from(aiAnalysisRuns).where(eq(aiAnalysisRuns.subject, subject));
}

export async function cleanWorklogFixture(): Promise<void> {
	const db = getDb();
	await db.delete(aiAnalysisRuns);
	await db.delete(aiAnalysisQuota);
	await db.delete(analysisWorklogZones);
	await db.delete(analysisWorklogSettings);
	const ids = seeded.splice(0);
	for (let i = 0; i < ids.length; i += 500) {
		await db.delete(sessions).where(inArray(sessions.sessionId, ids.slice(i, i + 500)));
	}
}

export const stamp = (date: string, time = "10:00:00") => `${date} ${time}`;
export { toDbTimestamp };
