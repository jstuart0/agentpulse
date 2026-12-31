import { _dispatchIdleForTest } from "../services/push/dispatch.js";
import { _turnSettleIdleForTest } from "../services/push/turn-settle.js";

/**
 * Everything started so far has finished: every dispatch and every settle fire, however slow the database is.
 * Nothing waits on a timer; a counter of work in flight is what is awaited.
 */
export async function quiesce(): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await new Promise((resolve) => setImmediate(resolve));
		await _dispatchIdleForTest();
		await _turnSettleIdleForTest();
	}
}

/**
 * A scheduler a test advances by hand, matching `Scheduler` in push/turn-settle.ts: `advance(ms)` runs every
 * timer that falls due, in order, and gives each a few ticks to finish its awaits. No real time passes.
 */
export function manualScheduler() {
	let now = 0;
	let nextId = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const scheduler = (fn: () => void, ms: number): (() => void) => {
		const id = ++nextId;
		timers.set(id, { at: now + ms, fn });
		return () => void timers.delete(id);
	};
	const advance = async (ms: number) => {
		const target = now + ms;
		for (;;) {
			let due: [number, { at: number; fn: () => void }] | undefined;
			for (const entry of timers) {
				if (entry[1].at <= target && (!due || entry[1].at < due[1].at)) due = entry;
			}
			if (!due) break;
			timers.delete(due[0]);
			now = due[1].at;
			due[1].fn();
			// A fire is a few awaits long; a gated one stays pending, so don't wait for it to finish.
			for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
		}
		now = target;
	};
	return { scheduler, advance, pending: () => timers.size, now: () => now };
}
