/**
 * The supervisor's one holder of "what the server takes for usage" and "the newest Codex rate-limit windows
 * the observer saw" (AGEN-164). The observer is started before registration answers, so the feature list is
 * bound later: until then `offers()` is false and nothing is posted (an older server must never be sent a
 * route it would 404). The heartbeat reads `rateLimitsSnapshot()`; the observer calls `publishRateLimits()`.
 */
import {
	SESSION_USAGE_SERVER_FEATURE,
	type SupervisorRateLimits,
} from "../../shared/agent-usage.js";
import type { ServerFeatures } from "./server-features.js";

export interface UsageState {
	/** Called once, after registration, with the holder every heartbeat keeps current. */
	bindServerFeatures(features: ServerFeatures): void;
	/** True only once bound and the server has said it takes usage. */
	offers(): boolean;
	/** Keeps the later window set; one with an older `observedAt` is ignored. */
	publishRateLimits(limits: SupervisorRateLimits | null): void;
	rateLimitsSnapshot(): SupervisorRateLimits | null;
}

export function createUsageState(): UsageState {
	let features: ServerFeatures | null = null;
	let rates: SupervisorRateLimits | null = null;
	return {
		bindServerFeatures(f) {
			features = f;
		},
		offers: () => features?.has(SESSION_USAGE_SERVER_FEATURE) ?? false,
		publishRateLimits(limits) {
			if (!limits) return;
			if (rates === null || limits.observedAt >= rates.observedAt) rates = limits;
		},
		rateLimitsSnapshot: () => rates,
	};
}
