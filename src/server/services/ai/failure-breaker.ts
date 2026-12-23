/**
 * A per-subject circuit breaker for calls that cost the single-call maximum when they fail (a provider that
 * times out, or that a gateway cuts off). `failures` such failures within the window close the door for that
 * subject; after the open period one probe goes through, and a failure re-opens it for the next, longer period
 * (`steps`). A success resets the subject. In memory and per process: with N replicas it is N times looser.
 *
 * Extracted from the session summary service so the analysis worker can own its own instance.
 */
interface BreakerState {
	failures: number[];
	/** Opens since the last success: the index of the next open period. */
	opens: number;
	openUntil: number;
	lastFailure: number;
}

type Millis = number | (() => number);

export interface FailureBreakerOptions {
	/** Failures inside this window open the breaker. May be a function, read at each use. */
	windowMs: Millis;
	/** An entry idle this long past its open period is dropped. May be a function, read at each use. */
	idleDropMs: Millis;
	/** The open periods, in order, the last one repeating. */
	steps: readonly number[];
	/** Failures in the window that open the breaker. */
	failures: number;
	maxEntries: number;
}

export interface FailureBreaker {
	recordFailure(subject: string, now?: number): void;
	recordSuccess(subject: string): void;
	/** Whole seconds the subject must wait while its breaker is open; 0 when closed. */
	retryAfterSeconds(subject: string, now?: number): number;
	reset(): void;
	size(): number;
	has(subject: string): boolean;
}

const read = (value: Millis): number => (typeof value === "function" ? value() : value);

export function createFailureBreaker(options: FailureBreakerOptions): FailureBreaker {
	const breakers = new Map<string, BreakerState>();

	function prune(now: number): void {
		for (const [subject, state] of breakers) {
			// Idle is counted from the end of the open period, so a probe just after the longest one keeps its level.
			if (now - Math.max(state.openUntil, state.lastFailure) > read(options.idleDropMs)) {
				breakers.delete(subject);
			}
		}
	}

	return {
		recordFailure(subject, now = Date.now()) {
			prune(now);
			const state = breakers.get(subject) ?? {
				failures: [],
				opens: 0,
				openUntil: 0,
				lastFailure: now,
			};
			breakers.delete(subject);
			state.lastFailure = now;
			state.failures = state.failures.filter((t) => now - t < read(options.windowMs));
			state.failures.push(now);
			if (
				now >= state.openUntil &&
				(state.failures.length >= options.failures || state.opens > 0)
			) {
				const step = Math.min(state.opens, options.steps.length - 1);
				state.openUntil = now + (options.steps[step] as number);
				state.opens += 1;
				state.failures = [];
			}
			breakers.set(subject, state);
			while (breakers.size > options.maxEntries) {
				breakers.delete(breakers.keys().next().value as string);
			}
		},
		recordSuccess(subject) {
			breakers.delete(subject);
		},
		retryAfterSeconds(subject, now = Date.now()) {
			const left = (breakers.get(subject)?.openUntil ?? 0) - now;
			return left > 0 ? Math.max(1, Math.ceil(left / 1000)) : 0;
		},
		reset: () => breakers.clear(),
		size: () => breakers.size,
		has: (subject) => breakers.has(subject),
	};
}
