/**
 * The settle window behind the "Your turn" push.
 *
 * An agent that has stopped is not yet a person's turn: a subagent or a scheduled wake-up may still bring it
 * back. So a `Stop` only arms a per-session candidate, and the push is sent when the window passes with nothing
 * else having happened. Everything here is in memory and best effort (D22): a restart forgets the candidates
 * armed in the last window, and a stale push inside one of the residual windows costs little.
 *
 * Callers say what happened (`noteStop`, `cancelSettle`, `flushSettle`), always after the write behind it
 * committed. The module decides nothing about the database: the row read, the ingest-queue probe, the timer and
 * the sink are injected through `configureTurnSettle`, and `startTurnSettle` wires the production ones.
 * None of the entry points does I/O or throws; with the module off every call is a no-op.
 */
import { parseStoredTimestamp } from "../../../shared/timestamp.js";
import { clampedEnvNumber } from "../../config.js";
import { readSettleState } from "./device-source.js";
import { type DispatchResult, dispatchEvent } from "./dispatch.js";
import { type PushLogger, consolePushLogger } from "./types.js";

export const DEFAULT_SETTLE_MS = 30_000;
export const DEFAULT_PENDING_SETTLE_MS = 600_000;
const MAX_SETTLE_MS = 600_000;
const MAX_PENDING_SETTLE_MS = 3_600_000;

/** Candidates kept at once. Past this the oldest is dropped. */
export const MAX_CANDIDATES = 10_000;
/** How often a session whose ingest queue is busy is looked at again, and how many times before giving up. */
export const BUSY_RECHECK_MS = 2_000;
export const MAX_BUSY_RECHECKS = 15;
/** A dispatch that answers `retry` is tried once more after this long. */
export const RETRY_AFTER_MS = 15_000;
const DROP_LOG_EVERY_MS = 10_000;

/**
 * What a Claude `Stop` says is still in flight. Shell work (a dev server) never holds the push back;
 * agent work or a schedule does, and a missing or malformed report is treated as nothing (best effort, D-N5).
 */
export type PendingClass = "none" | "shells" | "agent_work" | "unknown";

const SHELL_LIKE_TASK_TYPES: ReadonlySet<string> = new Set(["shell", "monitor"]);

function isShellLike(entry: unknown): boolean {
	if (typeof entry !== "object" || entry === null) return false;
	const type = (entry as Record<string, unknown>).type;
	return typeof type === "string" && SHELL_LIKE_TASK_TYPES.has(type);
}

/** Pure; never throws, whatever the payload carries. */
export function classifyPending(payload: unknown): PendingClass {
	const fields = (typeof payload === "object" && payload !== null ? payload : {}) as Record<
		string,
		unknown
	>;
	const tasks = fields.background_tasks;
	const crons = fields.session_crons;
	const agentWork =
		(Array.isArray(tasks) && tasks.some((entry) => !isShellLike(entry))) ||
		(Array.isArray(crons) && crons.length > 0);
	if (agentWork) return "agent_work";
	if (!Array.isArray(tasks) || !Array.isArray(crons)) return "unknown";
	return tasks.length === 0 && crons.length === 0 ? "none" : "shells";
}

/** The session row as the fire-time check reads it. */
export interface SettleRowState {
	isWorking: boolean;
	lastAgentTurnCompletedAt: string | null;
	lastUserAcknowledgedAt: string | null;
	status: string;
	isArchived: boolean;
	/** An open permission or approval wait in `metadata.permissionWait`, or a live watcher (HITL) request. */
	hasOpenWait: boolean;
}

export interface SettledInfo {
	sessionId: string;
	turnKey: string;
	origin?: string;
	/** 1 the first time, 2 on the single retry. A one-shot side effect (a broadcast) belongs to attempt 1. */
	attempt: 1 | 2;
	/** In memory: the candidate is still the current one and the session's ingest queue is idle. */
	stillValid: () => boolean;
}

export type Scheduler = (fn: () => void, ms: number) => () => void;

export interface TurnSettleOptions {
	settleMs: number;
	pendingSettleMs: number;
	scheduler?: Scheduler;
	readSettleState: (sessionId: string) => Promise<SettleRowState | null>;
	isIngestBusy: (sessionId: string) => boolean;
	/** `retry` asks for one more attempt after `RETRY_AFTER_MS`. */
	onSettled: (
		info: SettledInfo,
	) => Promise<DispatchResult | undefined> | DispatchResult | undefined;
	now?: () => number;
	logger?: PushLogger;
}

interface Candidate {
	generation: number;
	stopAt: string;
	turnKey: string;
	origin?: string;
	cancel: () => void;
	busyRechecks: number;
}

/** A candidate that passed its check and is being delivered; kept so `stillValid` and a cancel can reach it. */
interface Firing {
	generation: number;
	/** A flush runs inside the `SessionEnd` task itself, so the queue is never idle for it. */
	skipQueueProbe: boolean;
	cancelRetry?: () => void;
}

export function defaultScheduler(fn: () => void, ms: number): () => void {
	const handle = setTimeout(fn, ms);
	handle.unref?.();
	return () => clearTimeout(handle);
}

interface Active extends Required<Omit<TurnSettleOptions, "scheduler" | "logger" | "now">> {
	scheduler: Scheduler;
	logger: PushLogger;
	now: () => number;
}

let active: Active | null = null;
let nextGeneration = 0;
const candidates = new Map<string, Candidate>();
const firing = new Map<string, Firing>();
const pendingFires = new Set<Promise<void>>();
const dropCounts = new Map<string, number>();
let lastDropLogAt = Number.NEGATIVE_INFINITY;

function noteDrop(reason: string): void {
	dropCounts.set(reason, (dropCounts.get(reason) ?? 0) + 1);
	if (!active) return;
	const now = active.now();
	if (now - lastDropLogAt < DROP_LOG_EVERY_MS) return;
	lastDropLogAt = now;
	for (const [dropped, count] of dropCounts)
		active.logger.warn("settle: dropped", { reason: dropped, count });
	dropCounts.clear();
}

function stopFiring(sessionId: string): void {
	firing.get(sessionId)?.cancelRetry?.();
	firing.delete(sessionId);
}

function forget(sessionId: string): void {
	candidates.get(sessionId)?.cancel();
	candidates.delete(sessionId);
	stopFiring(sessionId);
}

/** Turns the module on with these parts, or off (null) and drops every candidate. Always starts from nothing. */
export function configureTurnSettle(options: TurnSettleOptions | null): void {
	for (const sessionId of [...candidates.keys(), ...firing.keys()]) forget(sessionId);
	active = options
		? {
				...options,
				scheduler: options.scheduler ?? defaultScheduler,
				logger: options.logger ?? consolePushLogger,
				now: options.now ?? Date.now,
			}
		: null;
}

export interface StopNote {
	/** The `lastAgentTurnCompletedAt` the Stop's own processing wrote. */
	stopAt: string;
	turnKey: string;
	pending: PendingClass;
	origin?: string;
}

/** A Stop (accepted, not latched, committed): arm or re-arm the session's candidate with a new generation. */
export function noteStop(sessionId: string, note: StopNote): void {
	const current = active;
	if (!current) return;
	try {
		forget(sessionId);
		if (candidates.size >= MAX_CANDIDATES) {
			const oldest = candidates.keys().next().value;
			if (oldest !== undefined) {
				forget(oldest);
				noteDrop("overflow");
			}
		}
		const generation = ++nextGeneration;
		const candidate: Candidate = {
			generation,
			stopAt: note.stopAt,
			turnKey: note.turnKey,
			origin: note.origin,
			cancel: () => {},
			busyRechecks: 0,
		};
		candidates.set(sessionId, candidate);
		const windowMs = note.pending === "agent_work" ? current.pendingSettleMs : current.settleMs;
		candidate.cancel = current.scheduler(() => track(fire(sessionId, generation, false)), windowMs);
	} catch {
		noteDrop("internal_error");
	}
}

/** Something happened that makes the turn not the person's yet, or no longer needed: nothing will fire. */
export function cancelSettle(sessionId: string): void {
	if (!active) return;
	forget(sessionId);
}

/** The process has exited (`SessionEnd`): fire the session's candidate now, whatever the window, even if completed. */
export function flushSettle(sessionId: string): void {
	const candidate = candidates.get(sessionId);
	if (!active || !candidate) return;
	candidate.cancel();
	track(fire(sessionId, candidate.generation, true));
}

function stillValid(sessionId: string, generation: number): boolean {
	const current = active;
	if (!current) return false;
	const delivering = firing.get(sessionId);
	if (delivering?.generation === generation) {
		return delivering.skipQueueProbe || !current.isIngestBusy(sessionId);
	}
	return candidates.get(sessionId)?.generation === generation && !current.isIngestBusy(sessionId);
}

/** The row check. A Stop redelivered inside the window moves `lastAgentTurnCompletedAt` later, which is fine. */
function rowAllowsPush(state: SettleRowState | null, stopAt: string, flushed: boolean): boolean {
	if (!state || state.isWorking || state.isArchived || state.hasOpenWait) return false;
	if (state.status === "failed" || (state.status === "completed" && !flushed)) return false;
	const stoppedAt = parseStoredTimestamp(stopAt);
	const completedAt = parseStoredTimestamp(state.lastAgentTurnCompletedAt);
	if (stoppedAt === null || completedAt === null || completedAt < stoppedAt) return false;
	if (state.lastUserAcknowledgedAt === null) return true;
	const acknowledgedAt = parseStoredTimestamp(state.lastUserAcknowledgedAt);
	return acknowledgedAt !== null && acknowledgedAt < stoppedAt;
}

function track(fired: Promise<void>): void {
	pendingFires.add(fired);
	void fired.finally(() => pendingFires.delete(fired));
}

async function fire(sessionId: string, generation: number, flushed: boolean): Promise<void> {
	const current = active;
	try {
		let candidate = candidates.get(sessionId);
		if (!current || candidate?.generation !== generation) return;
		if (!flushed && current.isIngestBusy(sessionId)) {
			if (candidate.busyRechecks >= MAX_BUSY_RECHECKS) {
				candidates.delete(sessionId);
				noteDrop("queue_busy");
				return;
			}
			candidate.busyRechecks += 1;
			candidate.cancel = current.scheduler(
				() => track(fire(sessionId, generation, false)),
				BUSY_RECHECK_MS,
			);
			return;
		}
		const state = await current.readSettleState(sessionId);
		candidate = candidates.get(sessionId);
		if (active !== current || candidate?.generation !== generation) return;
		candidates.delete(sessionId);
		if (!rowAllowsPush(state, candidate.stopAt, flushed)) return;
		firing.set(sessionId, { generation, skipQueueProbe: flushed });
		const { turnKey, origin } = candidate;
		const info = (attempt: 1 | 2): SettledInfo => ({
			sessionId,
			turnKey,
			origin,
			attempt,
			stillValid: () => stillValid(sessionId, generation),
		});
		const result = await current.onSettled(info(1));
		const delivering = firing.get(sessionId);
		if (active !== current || delivering?.generation !== generation) return;
		if (result !== "retry") {
			firing.delete(sessionId);
			return;
		}
		delivering.cancelRetry = current.scheduler(
			() => track(retryOnce(sessionId, generation, info(2))),
			RETRY_AFTER_MS,
		);
	} catch {
		noteDrop("internal_error");
		if (firing.get(sessionId)?.generation === generation) firing.delete(sessionId);
	}
}

async function retryOnce(sessionId: string, generation: number, info: SettledInfo): Promise<void> {
	const current = active;
	try {
		if (!current || !info.stillValid()) {
			noteDrop("retry_stale");
			return;
		}
		const result = await current.onSettled(info);
		if (result === "retry") noteDrop("retry_exhausted");
	} catch {
		noteDrop("internal_error");
	} finally {
		if (firing.get(sessionId)?.generation === generation) firing.delete(sessionId);
	}
}

const NO_INGEST_QUEUE_PROBE = () => false;
let ingestQueueProbe: (sessionId: string) => boolean = NO_INGEST_QUEUE_PROBE;

/** The ingest route registers its queue probe here, so this module need not import the route. */
export function setIngestQueueProbe(probe: (sessionId: string) => boolean): void {
	ingestQueueProbe = probe;
}

let settledListener: ((sessionId: string) => void) | null = null;

/** Called once per settled turn, before the push is dispatched and independently of it (the web's frame). */
export function setTurnSettledListener(listener: ((sessionId: string) => void) | null): void {
	settledListener = listener;
}

async function dispatchSettled(info: SettledInfo): Promise<DispatchResult> {
	// Only a candidate that is still current is announced: a prompt queued during the row read has moved the turn on.
	if (info.attempt === 1 && info.stillValid()) {
		try {
			settledListener?.(info.sessionId);
		} catch {
			noteDrop("listener_error");
		}
	}
	return dispatchEvent(
		{ type: "turn_completed", sessionId: info.sessionId, turnKey: info.turnKey },
		info.origin,
		{ stillValid: info.stillValid },
	);
}

let windows: { settleMs: number; pendingSettleMs: number } | null = null;

/** The windows `startTurnSettle` last read from the environment, or null while off. */
export function getTurnSettleWindows(): { settleMs: number; pendingSettleMs: number } | null {
	return windows;
}

/** Boot: reads the two windows from the environment and turns the module on, independent of whether push is set up. */
export function startTurnSettle(overrides: Partial<TurnSettleOptions> = {}): void {
	const settleMs = clampedEnvNumber(
		"AGENTPULSE_PUSH_TURN_SETTLE_MS",
		DEFAULT_SETTLE_MS,
		0,
		MAX_SETTLE_MS,
	);
	const pendingSettleMs = clampedEnvNumber(
		"AGENTPULSE_PUSH_TURN_PENDING_SETTLE_MS",
		DEFAULT_PENDING_SETTLE_MS,
		0,
		MAX_PENDING_SETTLE_MS,
	);
	windows = { settleMs, pendingSettleMs };
	configureTurnSettle({
		settleMs,
		pendingSettleMs,
		readSettleState,
		isIngestBusy: (sessionId) => ingestQueueProbe(sessionId),
		onSettled: dispatchSettled,
		...overrides,
	});
}

/** Shutdown: nothing fires after this and no candidate is kept. */
export function stopTurnSettle(): void {
	windows = null;
	configureTurnSettle(null);
}

/** Test seam: resolves when every fire started so far has finished. */
export async function _turnSettleIdleForTest(): Promise<void> {
	while (pendingFires.size > 0) await Promise.allSettled([...pendingFires]);
}

/** Test seam: back to off, with the drop log's pacing and the probes at their defaults. */
export function _resetTurnSettleForTest(): void {
	stopTurnSettle();
	pendingFires.clear();
	dropCounts.clear();
	lastDropLogAt = Number.NEGATIVE_INFINITY;
	ingestQueueProbe = NO_INGEST_QUEUE_PROBE;
	settledListener = null;
}

/** Test seam: whether the ingest route has registered its queue probe (the default says "never busy"). */
export function _hasIngestQueueProbeForTest(): boolean {
	return ingestQueueProbe !== NO_INGEST_QUEUE_PROBE;
}

/** Test seam: how many candidates are armed. */
export function _candidateCountForTest(): number {
	return candidates.size;
}
