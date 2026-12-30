/**
 * The daily work log service (AGEN-166): settings and zone history, the day's candidate sessions, creating a run
 * for a date (scheduled or asked for), and the day view. A work-log run is an analysis run with a date: the same
 * executor, slot, quota and tombstone rules as a report (`runs-store.ts`), plus `kind`, `worklog_date`,
 * `schedule_key` and `priority`. A day may also have saved versions (`worklog-edits.ts`), and the person's choice
 * among them decides what the day shows. Nothing here calls a model or the network.
 *
 * Writers of `analysis_worklog_settings`: this module and `user-management.ts` (`disableWorklogForUser`).
 */
import { and, desc, eq, gte, inArray, like, lte, sql } from "drizzle-orm";
import type {
	AnalysisRunResponse,
	AnalysisRunStatus,
	AnalysisScopeSession,
} from "../../../../shared/analysis-report.js";
import {
	WORKLOG_CANDIDATE_LIMIT,
	WORKLOG_MANUAL_LIMIT,
	WORKLOG_MAX_LIST_DAYS,
	WORKLOG_MAX_SESSIONS,
	type WorklogDayEntry,
	type WorklogDayState,
	type WorklogDayView,
	type WorklogNewerRun,
	type WorklogOverCapSession,
	type WorklogSettings,
	type WorklogVersionEntry,
	type WorklogVersionView,
} from "../../../../shared/analysis-worklog.js";
import { getDb } from "../../../db/client.js";
import {
	aiAnalysisRunSessions,
	aiAnalysisRuns,
	analysisWorklogSettings,
	analysisWorklogZones,
	sessions,
} from "../../../db/schema/index.js";
import { withTransaction } from "../../../db/with-transaction.js";
import { canReadSession } from "../../authorization.js";
import { getMode } from "../../instance-mode.js";
import { isIanaZone } from "../../mobile-devices-service.js";
import { toDbTimestamp } from "../../util/db-time.js";
import { listWorklogCandidates } from "./consent.js";
import {
	type ZoneRow,
	dayWindow,
	localDate,
	planZoneChange,
	todayAndYesterday,
	zoneForDate,
	zoneInForce,
} from "./day-window.js";
import {
	type RunRow,
	type RunViewer,
	buildRunView,
	createNoSessionsRun,
	createRun,
	hiddenExpression,
	ownersOf,
	ownsRun,
	readHidden,
	runVisibility,
	subjectOf,
} from "./runs-store.js";
import { resolveWindowRange } from "./scope.js";
import { type Standing, listEdits, readStanding, readVisibleEdit } from "./worklog-edits.js";
import { WorklogError, type WorklogErrorCode } from "./worklog-error.js";
import { renderWorklogDraft, renderWorklogMarkdown } from "./worklog-render.js";

export { WorklogError, type WorklogErrorCode };

/** The log's subject: `user:<id>` for a signed-in person, `local` with auth off. */
export function worklogSubject(userId: string | null): string {
	return subjectOf({ userId, keyId: null });
}

export function serverTimezone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
export function isDateString(value: string): boolean {
	if (!DATE_SHAPE.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	// An impossible month or day is an Invalid Date, which `toISOString` throws on.
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// ── settings and zone history ───────────────────────────────────────────────

export async function readZones(
	subject: string,
	// biome-ignore lint/suspicious/noExplicitAny: a database or a transaction handle
	db: any = getDb(),
): Promise<ZoneRow[]> {
	const rows = await db
		.select({
			effectiveFrom: analysisWorklogZones.effectiveFrom,
			timezone: analysisWorklogZones.timezone,
		})
		.from(analysisWorklogZones)
		.where(eq(analysisWorklogZones.subject, subject));
	return rows as ZoneRow[];
}

export async function getWorklogSettings(
	subject: string,
	now = new Date(),
): Promise<WorklogSettings> {
	const [row] = await getDb()
		.select()
		.from(analysisWorklogSettings)
		.where(eq(analysisWorklogSettings.subject, subject))
		.limit(1);
	const zones = await readZones(subject);
	const inForce = zoneInForce(zones, now.getTime());
	const pending = inForce
		? (zones
				.filter((z) => z.effectiveFrom > inForce.effectiveFrom)
				.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1))[0] ?? null)
		: null;
	return {
		enabled: row?.enabled === true,
		enabledOn: row?.enabledOn ?? null,
		timezone: inForce?.timezone ?? null,
		pending: pending ? { effectiveFrom: pending.effectiveFrom, timezone: pending.timezone } : null,
		serverTimezone: serverTimezone(),
	};
}

export interface SaveSettingsInput {
	subject: string;
	userId: string | null;
	enabled: boolean;
	timezone: string;
}

/**
 * Turns the log on or off and sets the zone (W4). A zone change applies from the next date in the zone in force now,
 * a second change before that replaces the pending one, and the first zone applies from the day the log was turned on.
 * Turning it back on resets `enabled_on` to today, so the time it was off is never backfilled.
 */
export async function saveWorklogSettings(
	input: SaveSettingsInput,
	now = new Date(),
): Promise<WorklogSettings> {
	if (!isIanaZone(input.timezone)) throw new WorklogError("invalid_timezone");
	const stamp = now.toISOString();
	await withTransaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(analysisWorklogSettings)
			.where(eq(analysisWorklogSettings.subject, input.subject))
			.limit(1);
		const zones = await readZones(input.subject, tx);
		let inForceZone = input.timezone;
		if (zones.length === 0) {
			await tx.insert(analysisWorklogZones).values({
				subject: input.subject,
				effectiveFrom: localDate(now.getTime(), input.timezone),
				timezone: input.timezone,
			});
		} else {
			const plan = planZoneChange(zones, input.timezone, now.getTime());
			if (plan) {
				await tx
					.delete(analysisWorklogZones)
					.where(
						and(
							eq(analysisWorklogZones.subject, input.subject),
							sql`${analysisWorklogZones.effectiveFrom} > ${plan.deleteAfter}`,
						),
					);
				if (plan.insert) {
					await tx.insert(analysisWorklogZones).values({ subject: input.subject, ...plan.insert });
				}
			}
			inForceZone = zoneInForce(zones, now.getTime())?.timezone ?? input.timezone;
		}
		const turningOn = input.enabled && row?.enabled !== true;
		const enabledOn = turningOn
			? localDate(now.getTime(), inForceZone)
			: (row?.enabledOn ?? (input.enabled ? localDate(now.getTime(), inForceZone) : null));
		await tx
			.insert(analysisWorklogSettings)
			.values({
				subject: input.subject,
				userId: input.userId,
				enabled: input.enabled,
				enabledOn,
				updatedAt: stamp,
			})
			.onConflictDoUpdate({
				target: analysisWorklogSettings.subject,
				set: { userId: input.userId, enabled: input.enabled, enabledOn, updatedAt: stamp },
			});
	});
	return getWorklogSettings(input.subject, now);
}

/** Inside `disableUser`'s transaction: the person's log goes off with their account. */
export async function disableWorklogForUser(
	// biome-ignore lint/suspicious/noExplicitAny: the admin-lock transaction handle
	tx: any,
	userId: string,
): Promise<void> {
	await tx
		.update(analysisWorklogSettings)
		.set({ enabled: false, updatedAt: new Date().toISOString() })
		.where(eq(analysisWorklogSettings.userId, userId));
}

// ── creating a run for a date ───────────────────────────────────────────────

export type EnqueueResult =
	| { ok: true; id: string }
	| { ok: true; noSessions: true }
	| { ok: false; code: "schedule_conflict" };

export interface EnqueueInput {
	subject: string;
	userId: string | null;
	date: string;
	trigger: "auto" | "manual";
	now?: Date;
}

async function countKeyed(
	subject: string,
	date: string,
	trigger: "auto" | "manual",
): Promise<number> {
	const [row] = await getDb()
		.select({ n: sql<number>`count(*)` })
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.kind, "worklog"),
				eq(aiAnalysisRuns.subject, subject),
				eq(aiAnalysisRuns.worklogDate, date),
				like(aiAnalysisRuns.scheduleKey, `worklog:${subject}:${date}:${trigger}:%`),
			),
		);
	return Number(row?.n ?? 0);
}

/**
 * Creates the run for one date. Refuses a date whose window hasn't ended, that the zone doesn't have, that is before
 * the log was turned on, or (manual) isn't the person's own local yesterday. A date with nothing to log gets one
 * terminal `no_sessions` row. The caller kicks the worker.
 */
export async function enqueueWorklogRun(input: EnqueueInput): Promise<EnqueueResult> {
	const now = input.now ?? new Date();
	const [settings] = await getDb()
		.select()
		.from(analysisWorklogSettings)
		.where(eq(analysisWorklogSettings.subject, input.subject))
		.limit(1);
	if (!settings || settings.enabled !== true) throw new WorklogError("worklog_disabled");
	const zones = await readZones(input.subject);
	const zone = zoneForDate(zones, input.date);
	const window = zone ? dayWindow(input.date, zone) : null;
	if (!zone || !window || window.end > now.getTime()) {
		throw new WorklogError("worklog_date_not_allowed");
	}
	if (settings.enabledOn && input.date < settings.enabledOn) {
		throw new WorklogError("worklog_date_not_allowed");
	}
	if (input.trigger === "manual") {
		const days = todayAndYesterday(zones, now.getTime());
		if (!days || days.yesterday !== input.date) throw new WorklogError("worklog_date_not_allowed");
		if ((await countKeyed(input.subject, input.date, "manual")) >= WORKLOG_MANUAL_LIMIT) {
			throw new WorklogError("worklog_manual_limit");
		}
	}

	const timeFrom = new Date(window.start).toISOString();
	const timeTo = new Date(window.end).toISOString();
	const range = await resolveWindowRange(new Date(window.start), new Date(window.end));
	const mode = await getMode();
	// Team mode with no user id has no owner to filter by: it reads nothing (never everyone's sessions).
	const candidates =
		range && !(mode === "team" && input.userId === null)
			? await listWorklogCandidates({
					onlyOwnerUserId: mode === "team" ? input.userId : null,
					startDb: toDbTimestamp(new Date(window.start)),
					lo: range.lo,
					hi: range.hi,
					limit: WORKLOG_CANDIDATE_LIMIT,
				})
			: [];
	if (candidates.length === 0) {
		// A manual attempt is counted like any other: it takes the next manual key.
		const manualKey =
			input.trigger === "manual"
				? `worklog:${input.subject}:${input.date}:manual:${(await countKeyed(input.subject, input.date, "manual")) + 1}`
				: undefined;
		await createNoSessionsRun({
			...(manualKey ? { scheduleKey: manualKey } : {}),
			subject: input.subject,
			requestedByUserId: input.userId,
			date: input.date,
			timezone: zone,
			timeFrom,
			timeTo,
			now,
		});
		return { ok: true, noSessions: true };
	}

	const covered = candidates.slice(0, WORKLOG_MAX_SESSIONS);
	const scope: AnalysisScopeSession[] = covered.map((c, i) => ({
		sessionId: c.sessionId,
		ordinal: i + 1,
		label: c.label,
		agentType: c.agentType,
		machine: c.machine,
		projectId: c.projectId,
	}));
	const used = await countKeyed(input.subject, input.date, input.trigger);
	const created = await createRun({
		subject: input.subject,
		requestedByUserId: input.userId,
		requestedByKeyId: null,
		timeFrom,
		timeTo,
		scope,
		excludedSessionIds: candidates.slice(WORKLOG_MAX_SESSIONS).map((c) => c.sessionId),
		now,
		worklog: {
			date: input.date,
			timezone: zone,
			scheduleKey: `worklog:${input.subject}:${input.date}:${input.trigger}:${used + 1}`,
			priority: input.trigger === "manual" ? 0 : 1,
		},
	});
	if (created.ok) return { ok: true, id: created.id };
	if (input.trigger === "manual" && created.code === "run_in_progress") {
		// A concurrent request may have taken both the slot and the last attempt number: say which is final.
		if ((await countKeyed(input.subject, input.date, "manual")) >= WORKLOG_MANUAL_LIMIT) {
			throw new WorklogError("worklog_manual_limit");
		}
	}
	if (created.code !== "schedule_conflict") throw new WorklogError(created.code);
	if (input.trigger === "auto") return { ok: false, code: "schedule_conflict" };
	// Another request took this attempt number. Count once more: at the limit it is final, else the caller retries.
	if ((await countKeyed(input.subject, input.date, "manual")) >= WORKLOG_MANUAL_LIMIT) {
		throw new WorklogError("worklog_manual_limit");
	}
	throw new WorklogError("busy");
}

// ── reading days ────────────────────────────────────────────────────────────

interface DayRunRow {
	id: string;
	status: AnalysisRunStatus;
	date: string;
	noSessions: boolean;
	errorCode: string | null;
	purgedAt: string | null;
	hidden: boolean;
	createdAt: string;
	requestedByUserId: string | null;
	requestedByKeyId: string | null;
}

const truthy = (v: unknown) => v === true || v === 1 || v === "1" || v === "t";

async function runsInRange(subject: string, from: string, to: string): Promise<DayRunRow[]> {
	const rows = await getDb()
		.select({
			id: aiAnalysisRuns.id,
			status: aiAnalysisRuns.status,
			date: aiAnalysisRuns.worklogDate,
			noSessions: aiAnalysisRuns.noSessions,
			errorCode: aiAnalysisRuns.lastErrorCode,
			purgedAt: aiAnalysisRuns.purgedAt,
			createdAt: aiAnalysisRuns.createdAt,
			requestedByUserId: aiAnalysisRuns.requestedByUserId,
			requestedByKeyId: aiAnalysisRuns.requestedByKeyId,
			hidden: hiddenExpression,
		})
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.kind, "worklog"),
				eq(aiAnalysisRuns.subject, subject),
				gte(aiAnalysisRuns.worklogDate, from),
				lte(aiAnalysisRuns.worklogDate, to),
			),
		)
		.orderBy(desc(aiAnalysisRuns.createdAt), desc(aiAnalysisRuns.id));
	return rows.map((r) => ({
		id: r.id,
		status: r.status as AnalysisRunStatus,
		date: r.date ?? "",
		noSessions: truthy(r.noSessions),
		errorCode: r.errorCode ?? null,
		purgedAt: r.purgedAt,
		hidden: truthy(r.hidden),
		createdAt: r.createdAt,
		requestedByUserId: r.requestedByUserId,
		requestedByKeyId: r.requestedByKeyId,
	}));
}

/** A finished log over sessions: the only kind of run that can be shown, edited or chosen. */
const isLog = (r: DayRunRow) => r.status === "succeeded" && !r.noSessions;

/**
 * The W9 rule over one date's runs, newest first. A chosen log decides while its run exists, even when a newer
 * one does; with no choice the newest log decides. Never an older log in place of a removed one.
 */
function judgeDay(
	runs: readonly DayRunRow[],
	standing: Standing | null,
): Omit<WorklogDayEntry, "date"> & { chosen: DayRunRow | null } {
	const real = runs.find((r) => r.id === standing?.runId && isLog(r)) ?? runs.find(isLog);
	if (real) {
		const state: WorklogDayState = real.purgedAt !== null || real.hidden ? "tombstone" : "log";
		return { state, runId: real.id, status: real.status, errorCode: null, chosen: real };
	}
	const empty = runs.find((r) => r.status === "succeeded" && r.noSessions);
	if (empty) {
		return {
			state: "no_sessions",
			runId: empty.id,
			status: empty.status,
			errorCode: null,
			chosen: empty,
		};
	}
	const newest = runs[0];
	if (newest && (newest.status === "queued" || newest.status === "running")) {
		return {
			state: "pending",
			runId: newest.id,
			status: newest.status,
			errorCode: null,
			chosen: newest,
		};
	}
	if (newest && newest.status === "failed") {
		return {
			state: "failed",
			runId: newest.id,
			status: newest.status,
			errorCode: newest.errorCode,
			chosen: newest,
		};
	}
	return { state: "none", runId: null, status: null, errorCode: null, chosen: null };
}

/** The session ids each of these runs links to: what the hide rule reads. */
async function linkedSessions(runIds: readonly string[]): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	if (runIds.length === 0) return out;
	const links = await getDb()
		.select({ runId: aiAnalysisRunSessions.runId, sessionId: aiAnalysisRunSessions.sessionId })
		.from(aiAnalysisRunSessions)
		.where(inArray(aiAnalysisRunSessions.runId, [...runIds]));
	for (const link of links) {
		const list = out.get(link.runId) ?? [];
		list.push(link.sessionId);
		out.set(link.runId, list);
	}
	return out;
}

/** Whether each of these runs may be shown to the viewer. A run that isn't theirs is absent from the map. */
async function shownRuns(
	runs: readonly DayRunRow[],
	viewer: RunViewer,
): Promise<Map<string, boolean>> {
	const own = runs.filter((r) => ownsRun(viewer, r));
	const links = await linkedSessions(own.map((r) => r.id));
	const owners = await ownersOf([...new Set([...links.values()].flat())]);
	return new Map(
		own.map((r) => [
			r.id,
			runVisibility(
				{ purgedAt: r.purgedAt, hidden: r.hidden, sessionIds: links.get(r.id) ?? [] },
				viewer,
				owners,
			) === "run",
		]),
	);
}

/**
 * The dates in `[from, to]` that have a log or an attempt; up to 31 days, in at most four statements. A date
 * reads here as it does when opened by the same viewer.
 */
export async function listWorklogDays(
	subject: string,
	from: string,
	to: string,
	viewer: RunViewer,
): Promise<WorklogDayEntry[]> {
	if (!isDateString(from) || !isDateString(to) || from > to) throw new WorklogError("invalid_date");
	const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
	if (span > WORKLOG_MAX_LIST_DAYS) throw new WorklogError("invalid_date");
	const byDate = new Map<string, DayRunRow[]>();
	for (const run of await runsInRange(subject, from, to)) {
		const list = byDate.get(run.date) ?? [];
		list.push(run);
		byDate.set(run.date, list);
	}
	const standings = await readStanding(subject, from, to);
	const days = [...byDate.entries()].map(([date, runs]) => {
		const standing = standings.get(date) ?? null;
		return { date, standing, ...judgeDay(runs, standing) };
	});
	const shown = await shownRuns(
		days.flatMap((d) => (d.chosen && isLog(d.chosen) ? [d.chosen] : [])),
		viewer,
	);
	return days
		.map(({ date, standing, chosen, ...entry }): WorklogDayEntry => {
			if (!chosen || !isLog(chosen)) return { date, ...entry };
			const visible = shown.get(chosen.id);
			if (visible === undefined) {
				return { date, state: "none", runId: null, status: null, errorCode: null };
			}
			const pinned = standing?.runId === chosen.id ? standing : null;
			if (!visible || pinned?.editMissing) return { date, ...entry, state: "tombstone" };
			return { date, ...entry, ...(pinned?.editId ? { edited: true } : {}) };
		})
		.sort((a, b) => (a.date < b.date ? 1 : -1));
}

async function labelsOf(
	ids: readonly string[],
	viewer: RunViewer,
): Promise<WorklogOverCapSession[]> {
	if (ids.length === 0) return [];
	const rows = await getDb()
		.select({
			sessionId: sessions.sessionId,
			label: sessions.displayName,
			ownerUserId: sessions.ownerUserId,
		})
		.from(sessions)
		.where(inArray(sessions.sessionId, [...ids]));
	const actor = {
		userId: viewer.userId,
		label: "user" as const,
		role: viewer.role,
		mode: viewer.mode,
	};
	return rows
		.filter((r) => canReadSession(actor, { ownerUserId: r.ownerUserId ?? null }))
		.map((r) => ({ sessionId: r.sessionId, label: r.label?.trim() || r.sessionId.slice(0, 8) }));
}

/** A day or a version the viewer may change: their own, by a person the server can name. */
function isOwnDay(subject: string, viewer: RunViewer): boolean {
	if (viewer.mode === "team" && viewer.userId === null) return false;
	return subject === worklogSubject(viewer.userId);
}

type ShownRun = Extract<AnalysisRunResponse, { kind: "run" }>;

/** Everything a generated log renders to for one viewer. */
async function renderLog(view: ShownRun, date: string, viewer: RunViewer) {
	const report = view.report;
	if (!report) return null;
	const covered = new Set(view.scope.map((s) => s.sessionId));
	const overCapIds = view.excludedSessionIds.filter((id) => !covered.has(id));
	const overCap = await labelsOf(overCapIds, viewer);
	const mayHaveMore = overCapIds.length >= WORKLOG_CANDIDATE_LIMIT - WORKLOG_MAX_SESSIONS;
	const included = view.coverage?.sessions.filter((s) => s.included).length ?? view.scope.length;
	return {
		overCap,
		mayHaveMore,
		markdown: renderWorklogMarkdown({
			date,
			report,
			includedSessionCount: included,
			overCap,
			mayHaveMore,
		}),
		draftText: renderWorklogDraft({ date, report }),
	};
}

async function readRunRow(runId: string): Promise<RunRow | null> {
	const [row] = await getDb()
		.select()
		.from(aiAnalysisRuns)
		.where(eq(aiAnalysisRuns.id, runId))
		.limit(1);
	return (row as RunRow | undefined) ?? null;
}

/** The tombstone for a run whose edit could not be read: nothing else loaded for it may be returned. */
async function removedView(row: RunRow, viewer: RunViewer): Promise<AnalysisRunResponse | null> {
	return buildRunView((await readRunRow(row.id)) ?? row, viewer, true);
}

const generatedEntry = (
	run: { id: string; createdAt: string },
	inUse: boolean,
	removed: boolean,
): WorklogVersionEntry => ({
	runId: run.id,
	editId: null,
	version: null,
	createdAt: run.createdAt,
	inUse,
	removed,
});

/** The date's generated logs, newest first, each followed by its saved versions; a removed one stands alone. */
async function versionList(
	logs: readonly DayRunRow[],
	shown: ReadonlyMap<string, boolean>,
	inUse: { runId: string | null; editId: string | null },
): Promise<WorklogVersionEntry[]> {
	const edits = await listEdits(logs.filter((r) => shown.get(r.id)).map((r) => r.id));
	return logs.flatMap((run) => {
		const visible = shown.get(run.id);
		if (visible === undefined) return [];
		const chosenRun = run.id === inUse.runId;
		if (!visible) return [generatedEntry(run, chosenRun, true)];
		return [
			generatedEntry(run, chosenRun && inUse.editId === null, false),
			...edits
				.filter((e) => e.runId === run.id)
				.map((e) => ({
					runId: run.id,
					editId: e.id,
					version: e.version,
					createdAt: e.createdAt,
					inUse: chosenRun && inUse.editId === e.id,
					removed: false,
				})),
		];
	});
}

/** A generated log newer than the chosen one: the newest that can be shown, else the newest removed one. */
function newerThan(
	logs: readonly DayRunRow[],
	chosenRunId: string,
	shown: ReadonlyMap<string, boolean>,
): WorklogNewerRun | null {
	const newer = logs.slice(
		0,
		logs.findIndex((r) => r.id === chosenRunId),
	);
	const visible = newer.find((r) => shown.get(r.id));
	const run = visible ?? newer.find((r) => shown.has(r.id));
	return run ? { runId: run.id, createdAt: run.createdAt, removed: !visible } : null;
}

/**
 * One day for a viewer (W9): the version in use (a saved edit, or a generated log), its tombstone, "no
 * sessions", or "no log".
 */
export async function worklogDayView(
	subject: string,
	date: string,
	viewer: RunViewer,
): Promise<WorklogDayView> {
	if (!isDateString(date)) throw new WorklogError("invalid_date");
	const zones = await readZones(subject);
	const timezone = zoneForDate(zones, date);
	const runs = await runsInRange(subject, date, date);
	const standing = (await readStanding(subject, date, date)).get(date) ?? null;
	const judged = judgeDay(runs, standing);
	const latest = runs[0] ? { status: runs[0].status, errorCode: runs[0].errorCode } : null;
	const manualUsed = await countKeyed(subject, date, "manual");
	const base: Omit<WorklogDayView, "state"> = {
		date,
		timezone,
		latest,
		manualUsed,
		manualLimit: WORKLOG_MANUAL_LIMIT,
		overCap: [],
		mayHaveMore: false,
		markdown: null,
		run: null,
		choiceToken: standing?.token ?? null,
		canEdit: false,
		edit: null,
		draftText: null,
		newer: null,
		versions: [],
	};
	if (judged.state !== "log" && judged.state !== "tombstone") {
		return { ...base, state: judged.state };
	}
	const row = await readRunRow(judged.runId ?? "");
	if (!row) return { ...base, state: "none" };
	const view = await buildRunView(row, viewer, await readHidden(row.id));
	if (!view) return { ...base, state: "none" };
	const logs = runs.filter(isLog);
	const shown = await shownRuns(logs, viewer);
	const pinned = standing?.runId === row.id ? standing : null;
	const versions = await versionList(logs, shown, {
		runId: row.id,
		editId: pinned?.editId ?? null,
	});
	const newer = pinned ? newerThan(logs, row.id, shown) : null;
	const around = { ...base, versions, newer };
	if (view.kind === "tombstone") return { ...around, state: "tombstone", run: view };
	const rendered = await renderLog(view, date, viewer);
	if (!rendered) return { ...around, state: "failed", run: view };
	const log: WorklogDayView = {
		...around,
		...rendered,
		state: "log",
		run: view,
		canEdit: isOwnDay(subject, viewer),
	};
	if (!pinned?.editId) return log;
	// Last, so that its consent condition covers everything answered with the text.
	const edit = await readVisibleEdit(row.id, pinned.editId);
	if (edit) return { ...log, edit, draftText: edit.text };
	return {
		...base,
		state: "tombstone",
		run: await removedView(row, viewer),
		newer,
		versions: versions.flatMap((v) => {
			if (v.runId !== row.id) return [v];
			return v.editId === null ? [{ ...v, inUse: true, removed: true }] : [];
		}),
	};
}

/**
 * One version opened from the list: a generated log, or one of its edits. The run must be this subject's log for
 * this date and the edit must be that run's; anything else is `worklog_version_not_found`.
 */
export async function worklogVersionView(
	subject: string,
	date: string,
	runId: string,
	editId: string | null,
	viewer: RunViewer,
): Promise<WorklogVersionView> {
	if (!isDateString(date)) throw new WorklogError("invalid_date");
	const [row] = await getDb()
		.select()
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.id, runId),
				eq(aiAnalysisRuns.subject, subject),
				eq(aiAnalysisRuns.kind, "worklog"),
				eq(aiAnalysisRuns.worklogDate, date),
			),
		)
		.limit(1);
	const missing = () => new WorklogError("worklog_version_not_found");
	if (!row || row.status !== "succeeded" || row.noSessions) throw missing();
	if (editId !== null && !(await listEdits([runId])).some((e) => e.id === editId)) throw missing();
	const view = await buildRunView(row as RunRow, viewer, await readHidden(runId));
	if (!view) throw missing();
	const standing = (await readStanding(subject, date, date)).get(date);
	const nothing = {
		date,
		markdown: null,
		edit: null,
		draftText: null,
		canEdit: false,
		choiceToken: standing?.token ?? null,
	};
	if (view.kind === "tombstone") return { ...nothing, run: view };
	const rendered = await renderLog(view, date, viewer);
	if (!rendered) throw missing();
	const version: WorklogVersionView = {
		...nothing,
		run: view,
		markdown: rendered.markdown,
		draftText: rendered.draftText,
		canEdit: isOwnDay(subject, viewer),
	};
	if (editId === null) return version;
	const edit = await readVisibleEdit(runId, editId);
	if (edit) return { ...version, edit, draftText: edit.text };
	const removed = await removedView(row as RunRow, viewer);
	if (!removed) throw missing();
	return { ...nothing, run: removed };
}
