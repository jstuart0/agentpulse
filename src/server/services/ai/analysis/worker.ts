/**
 * The analysis worker (AGEN-165, D14): one run per process at a time, claimed from the table, a watchdog that
 * aborts the call when the lease runs out, and a graceful stop that aborts the call in flight and waits (bounded)
 * for the run to be settled and marked interrupted.
 */
import { isShuttingDown } from "../../../drain-state.js";
import { summaryLeaseSeconds } from "../session-summary/service-limits.js";
import { registerConsentWithdrawnListener } from "./consent.js";
import { executeRun } from "./executor.js";
import { claimNextRun, getRunRow, reclaimExpiredRuns, runIncludes } from "./runs-store.js";

const POLL_MS = 5000;
const STOP_WAIT_MS = 2000;

interface Active {
	runId: string;
	controller: AbortController;
	reason: "lease" | "shutdown" | "consent" | null;
	done: Promise<void>;
}

let active: Active | null = null;

// A withdrawal that touches the session the active run reads stops the call now, not at its next check.
registerConsentWithdrawnListener((sessionId) => {
	const running = active;
	if (!running) return;
	void runIncludes(running.runId, sessionId).then((reads) => {
		if (!reads || active !== running) return;
		running.reason = running.reason ?? "consent";
		running.controller.abort();
	});
});
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

export interface WorkerHooks {
	leaseSeconds?: number;
	callTimeoutMs?: number;
}
let hooks: WorkerHooks = {};
export function _setAnalysisWorkerHooksForTest(next: WorkerHooks | null): void {
	hooks = next ?? {};
}

/** Claims and runs queued runs until none is left, or until a run puts itself back (a busy scan). */
export async function drainAnalysisQueue(): Promise<void> {
	if (ticking || isShuttingDown()) return;
	ticking = true;
	try {
		await reclaimExpiredRuns();
		while (!isShuttingDown()) {
			const leaseSeconds = hooks.leaseSeconds ?? summaryLeaseSeconds();
			const claimed = await claimNextRun(leaseSeconds);
			if (!claimed) return;
			const controller = new AbortController();
			const state: Active = {
				runId: claimed.row.id,
				controller,
				reason: null,
				done: Promise.resolve(),
			};
			const watchdog = setTimeout(() => {
				state.reason = state.reason ?? "lease";
				controller.abort();
			}, leaseSeconds * 1000);
			(watchdog as { unref?: () => void }).unref?.();
			active = state;
			state.done = executeRun(claimed, {
				signal: controller.signal,
				abortReason: () => state.reason,
				leaseSeconds,
				...(hooks.callTimeoutMs === undefined ? {} : { callTimeoutMs: hooks.callTimeoutMs }),
			});
			try {
				await state.done;
			} finally {
				clearTimeout(watchdog);
				active = null;
			}
			const after = await getRunRow(claimed.row.id);
			if (after?.status === "queued") return;
		}
	} finally {
		ticking = false;
	}
}

/** Starts the poll timer and tries once now. */
export function startAnalysisWorker(): void {
	if (timer) return;
	timer = setInterval(() => void drainAnalysisQueue().catch(logTickFailure), POLL_MS);
	(timer as { unref?: () => void }).unref?.();
	kickAnalysisWorker();
}

/** A run was created: look at the queue now instead of at the next poll. */
export function kickAnalysisWorker(): void {
	void drainAnalysisQueue().catch(logTickFailure);
}

function logTickFailure(error: unknown): void {
	console.error(
		"[analysis] worker tick failed",
		JSON.stringify({ name: (error as Error)?.name ?? "unknown" }),
	);
}

/** Graceful exit: stop polling, abort the call in flight, wait up to two seconds for it to settle. */
export async function stopAnalysisWorker(waitMs = STOP_WAIT_MS): Promise<void> {
	if (timer) clearInterval(timer);
	timer = null;
	const running = active;
	if (!running) return;
	running.reason = "shutdown";
	running.controller.abort();
	await Promise.race([running.done, new Promise<void>((resolve) => setTimeout(resolve, waitMs))]);
}
