import type { SupervisorRateLimits } from "../../shared/types.js";

const MINUTE_MS = 60_000;
/** After this the numbers are shown with an "as of" line; after the week they are hidden. */
export const RATE_LIMITS_STALE_MS = 15 * MINUTE_MS;
export const RATE_LIMITS_HIDDEN_MS = 7 * 24 * 60 * MINUTE_MS;

export function windowLabel(minutes: number): string {
	if (minutes === 300) return "5-hour window";
	if (minutes === 10_080) return "Weekly window";
	if (minutes % 60 === 0) return `${minutes / 60} h window`;
	return `${minutes} min window`;
}

export interface RateLimitsView {
	rows: Array<{ label: string; percent: number; resetsAt: string | null }>;
	/** Present when the numbers are older than 15 minutes. */
	asOf: string | null;
}

/** What the Hosts page shows of a host's Codex windows, or null to show nothing. */
export function deriveRateLimitsView(
	limits: SupervisorRateLimits | undefined,
	nowMs: number,
): RateLimitsView | null {
	if (!limits) return null;
	const observed = Date.parse(limits.observedAt);
	if (!Number.isFinite(observed)) return null;
	const age = nowMs - observed;
	if (age > RATE_LIMITS_HIDDEN_MS) return null;
	return {
		rows: limits.windows.map((w) => ({
			label: windowLabel(w.windowMinutes),
			percent: w.usedPercent,
			resetsAt: w.resetsAt,
		})),
		asOf: age > RATE_LIMITS_STALE_MS ? limits.observedAt : null,
	};
}
