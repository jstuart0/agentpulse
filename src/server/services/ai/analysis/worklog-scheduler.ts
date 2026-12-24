/**
 * The daily work-log scheduler (AGEN-166, W5, W7). One tick every 15 minutes, started only when the AI build is on.
 *
 * A tick does nothing while AI is off or paused or the Labs flag is closed, reads every enabled person's zone history and
 * recent work-log runs in one statement, works out in memory which of their two newest finished dates still need a
 * run, and only then looks at spend headroom, users and the slot. It writes nothing until it has a run to make.
 *
 * What a date's runs mean:
 *  - a succeeded run (even `no_sessions`), a terminal failure, a person's cancellation, or three counted failures ends
 *    the date;
 *  - a retryable failure is tried again 60 minutes after the first, and 6 hours after the second;
 *  - a failure of the kind that says nothing about the work (spend cap, spend share, consent) doesn't count and waits an
 *    hour;
 *  - the daily cap writes nothing: the date is tried again once the cap-day rolls over, when it has become the catch-up.
 */
import { eq, inArray, sql } from "drizzle-orm";
import { config } from "../../../config.js";
import { getDb } from "../../../db/client.js";
import {
	aiAnalysisRuns,
	analysisWorklogSettings,
	analysisWorklogZones,
	users,
} from "../../../db/schema/index.js";
import { isLabsFlagEnabled } from "../../labs-service.js";
import {
	IntervalScheduler,
	type PushLogger,
	createConsoleLogger,
} from "../../util/interval-scheduler.js";
import { isAiActive, isAiBuildEnabled } from "../feature.js";
import {
	type ZoneRow,
	addDays,
	dayWindow,
	scheduledStartMs,
	todayAndYesterday,
	zoneForDate,
} from "./day-window.js";
import { analysisHasHeadroom } from "./executor.js";
import { capDateFor } from "./runs-store.js";
import { WorklogError, enqueueWorklogRun } from "./worklog.js";

export const WORKLOG_TICK_MS = 15 * 60_000;
export const RETRY_AFTER_FIRST_FAILURE_MS = 60 * 60_000;
export const RETRY_AFTER_SECOND_FAILURE_MS = 6 * 60 * 60_000;
export const UNCOUNTED_WAIT_MS = 60 * 60_000;
export const MAX_COUNTED_ATTEMPTS = 3;
/** One tick starts at most this many runs; the rest wait for the next. */
export const MAX_DUE_PER_TICK = 25;
const SUBJECTS_PER_SLICE = 50;

/** These end the date: trying again would fail the same way. */
export const TERMINAL_CODES: ReadonlySet<string> = new Set([
	"no_provider",
	"provider_auth",
	"provider_refused",
	"parse_failed",
	"output_truncated",
	"not_authorized",
	"no_sessions",
]);

/** These say nothing about the work: no attempt is counted, and the next try waits an hour. */
export const UNCOUNTED_CODES: ReadonlySet<string> = new Set([
	"spend_cap_reached",
	"analysis_spend_share_reached",
	"consent_missing",
	"consent_withdrawn",
	"ai_inactive",
	"analysis_disabled",
]);

export interface RunBrief {
	id: string;
	date: string;
	status: string;
	errorCode: string | null;
	scheduleKey: string | null;
	completedAt: string | null;
}

export interface SubjectState {
	subject: string;
	userId: string | null;
	enabledOn: string | null;
	zones: ZoneRow[];
	runs: RunBrief[];
}

const isAuto = (run: RunBrief) => run.scheduleKey?.includes(":auto:") === true;

/** Should the scheduler make a run for this date now? `runs` are the date's runs. */
export function dateIsDue(runs: readonly RunBrief[], startMs: number, nowMs: number): boolean {
	if (
		runs.some((r) => r.status === "succeeded" || r.status === "queued" || r.status === "running")
	) {
		return false;
	}
	const auto = runs.filter(isAuto);
	const failedOrCancelled = auto.filter((r) => r.status === "failed" || r.status === "cancelled");
	const ended = failedOrCancelled.some(
		(r) =>
			(r.status === "failed" && TERMINAL_CODES.has(r.errorCode ?? "")) ||
			(r.status === "cancelled" && !UNCOUNTED_CODES.has(r.errorCode ?? "")),
	);
	if (ended) return false;
	const counted = auto.filter(
		(r) => r.status === "failed" && !UNCOUNTED_CODES.has(r.errorCode ?? ""),
	);
	if (counted.length >= MAX_COUNTED_ATTEMPTS) return false;
	const last = failedOrCancelled
		.map((r) => ({ run: r, at: r.completedAt ? Date.parse(r.completedAt) : Number.NaN }))
		.filter((x) => !Number.isNaN(x.at))
		.sort((a, b) => b.at - a.at)[0];
	if (!last) return nowMs >= startMs;
	const uncounted =
		UNCOUNTED_CODES.has(last.run.errorCode ?? "") || last.run.status === "cancelled";
	const wait = uncounted
		? UNCOUNTED_WAIT_MS
		: counted.length <= 1
			? RETRY_AFTER_FIRST_FAILURE_MS
			: RETRY_AFTER_SECOND_FAILURE_MS;
	return nowMs >= last.at + wait;
}

/** The dates (newest first) this person's log still needs a run for: yesterday, and the one before it. */
export function dueDates(state: SubjectState, nowMs: number): string[] {
	const days = todayAndYesterday(state.zones, nowMs);
	if (!days) return [];
	const out: string[] = [];
	for (const date of [days.yesterday, addDays(days.yesterday, -1)]) {
		if (state.enabledOn && date < state.enabledOn) continue;
		const zone = zoneForDate(state.zones, date);
		const window = zone ? dayWindow(date, zone) : null;
		if (!zone || !window || window.end > nowMs) continue;
		const start = scheduledStartMs(state.subject, date, zone);
		if (start === null) continue;
		if (
			dateIsDue(
				state.runs.filter((r) => r.date === date),
				start,
				nowMs,
			)
		)
			out.push(date);
	}
	return out;
}

/** Every enabled subject with its zones and its work-log runs of the last few days: one statement. */
export async function readSchedulerState(now: Date): Promise<SubjectState[]> {
	// The catch-up date is two before today, and today is at most one UTC day ahead of or behind the clock.
	const since = addDays(now.toISOString().slice(0, 10), -4);
	const rows = await getDb()
		.select({
			subject: analysisWorklogSettings.subject,
			userId: analysisWorklogSettings.userId,
			enabledOn: analysisWorklogSettings.enabledOn,
			effectiveFrom: analysisWorklogZones.effectiveFrom,
			timezone: analysisWorklogZones.timezone,
			runId: aiAnalysisRuns.id,
			runDate: aiAnalysisRuns.worklogDate,
			status: aiAnalysisRuns.status,
			errorCode: aiAnalysisRuns.lastErrorCode,
			scheduleKey: aiAnalysisRuns.scheduleKey,
			completedAt: aiAnalysisRuns.completedAt,
		})
		.from(analysisWorklogSettings)
		.innerJoin(
			analysisWorklogZones,
			eq(analysisWorklogZones.subject, analysisWorklogSettings.subject),
		)
		.leftJoin(
			aiAnalysisRuns,
			sql`${aiAnalysisRuns.kind} = 'worklog' AND ${aiAnalysisRuns.subject} = ${analysisWorklogSettings.subject} AND ${aiAnalysisRuns.worklogDate} >= ${since}`,
		)
		.where(eq(analysisWorklogSettings.enabled, true));
	const bySubject = new Map<string, SubjectState>();
	for (const row of rows) {
		let state = bySubject.get(row.subject);
		if (!state) {
			state = {
				subject: row.subject,
				userId: row.userId ?? null,
				enabledOn: row.enabledOn ?? null,
				zones: [],
				runs: [],
			};
			bySubject.set(row.subject, state);
		}
		if (!state.zones.some((z) => z.effectiveFrom === row.effectiveFrom)) {
			state.zones.push({ effectiveFrom: row.effectiveFrom, timezone: row.timezone });
		}
		if (row.runId && row.runDate && !state.runs.some((r) => r.id === row.runId)) {
			state.runs.push({
				id: row.runId,
				date: row.runDate,
				status: row.status ?? "",
				errorCode: row.errorCode ?? null,
				scheduleKey: row.scheduleKey ?? null,
				completedAt: row.completedAt ?? null,
			});
		}
	}
	return [...bySubject.values()];
}

export type TickSkip = "ai_inactive" | "labs_off" | "no_headroom";

export interface TickResult {
	skipped?: TickSkip;
	due: number;
	enqueued: number;
}

export interface TickOptions {
	now?: Date;
	/** Called after a run is queued; production wakes the analysis worker. */
	kick?: () => void;
	logger?: PushLogger;
}

/** Subjects the daily cap refused, by the cap-day that refused them: not asked again until it rolls over. */
const capBlocked = new Map<string, string>();
export function _resetWorklogSchedulerForTest(): void {
	capBlocked.clear();
}

async function usableUsers(ids: readonly string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows = await getDb()
		.select({ id: users.id, disabledAt: users.disabledAt })
		.from(users)
		.where(inArray(users.id, [...ids]));
	return new Set(rows.filter((r) => r.disabledAt === null).map((r) => r.id));
}

async function slotHeld(subject: string): Promise<boolean> {
	const [row] = await getDb()
		.select({ id: aiAnalysisRuns.id })
		.from(aiAnalysisRuns)
		.where(eq(aiAnalysisRuns.activeSubject, subject))
		.limit(1);
	return row !== undefined;
}

export async function runWorklogTick(options: TickOptions = {}): Promise<TickResult> {
	const now = options.now ?? new Date();
	if (!(await isAiActive())) return { skipped: "ai_inactive", due: 0, enqueued: 0 };

	const due: Array<{ state: SubjectState; date: string }> = [];
	let looked = 0;
	for (const state of await readSchedulerState(now)) {
		// Hundreds of people is hundreds of zone computations: hand the event loop back between slices.
		if (++looked % SUBJECTS_PER_SLICE === 0) await new Promise((resolve) => setImmediate(resolve));
		for (const date of dueDates(state, now.getTime())) due.push({ state, date });
	}
	if (due.length === 0) return { due: 0, enqueued: 0 };
	// The Labs flag is a stored setting: asked only when there is work, so a quiet tick stays one statement.
	if (!(await isLabsFlagEnabled("analysisReports"))) {
		return { skipped: "labs_off", due: due.length, enqueued: 0 };
	}
	if (!(await analysisHasHeadroom()))
		return { skipped: "no_headroom", due: due.length, enqueued: 0 };

	const usable = await usableUsers(due.flatMap((d) => (d.state.userId ? [d.state.userId] : [])));
	let enqueued = 0;
	for (const { state, date } of due.slice(0, MAX_DUE_PER_TICK)) {
		const person = state.userId !== null;
		// With auth on, the anonymous `local` log has no one to read it; with auth off, only it exists.
		if (!person && !config.disableAuth) continue;
		if (person && !usable.has(state.userId ?? "")) continue;
		const capDay = await capDateFor(state.subject, now);
		if (capBlocked.get(state.subject) === capDay) continue;
		if (await slotHeld(state.subject)) continue;
		try {
			const result = await enqueueWorklogRun({
				subject: state.subject,
				userId: state.userId,
				date,
				trigger: "auto",
				now,
			});
			if (result.ok && "id" in result) {
				enqueued++;
				options.kick?.();
			}
		} catch (error) {
			if (!(error instanceof WorklogError)) throw error;
			if (error.code === "daily_run_limit") capBlocked.set(state.subject, capDay);
		}
	}
	return { due: due.length, enqueued };
}

let scheduler: IntervalScheduler | null = null;

/** Starts the tick when the AI build is on; calling it again does nothing. */
export function startWorklogScheduler(logger: PushLogger = createConsoleLogger("worklog")): void {
	if (scheduler || !isAiBuildEnabled()) return;
	scheduler = new IntervalScheduler({
		name: "work log",
		intervalMs: WORKLOG_TICK_MS,
		tick: async () => {
			const { kickAnalysisWorker } = await import("./worker.js");
			await runWorklogTick({ kick: kickAnalysisWorker, logger });
		},
		logger,
	});
	scheduler.start();
}

export function stopWorklogScheduler(): void {
	scheduler?.stop();
	scheduler = null;
}
