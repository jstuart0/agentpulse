import { sameRateWindows } from "../../shared/agent-usage.js";
/**
 * What a supervisor says about its Codex rate-limit windows on the heartbeat (AGEN-164, phase 4). Read as
 * tolerantly as the outbox state: a heartbeat is never refused for this field, a field that is absent or
 * unreadable leaves what is stored, and a value outside what the server believes is clamped or dropped.
 */
import { isWithinWindow } from "../../shared/time-window.js";
import { parseStoredTimestamp } from "../../shared/timestamp.js";
import type { SupervisorRateLimitWindow, SupervisorRateLimits } from "../../shared/types.js";
import type { HeartbeatBody } from "./supervisor-exclude-state.js";

export { sameRateWindows };

const DAY_MS = 86_400_000;
const WINDOW_MINUTES_MAX = 50_400;
const MAX_WINDOWS = 2;

export type RateLimitsChange = { kind: "set"; value: SupervisorRateLimits } | { kind: "leave" };

function iso(value: unknown, nowMs: number, pastMs: number, futureMs: number): string | null {
	if (!isWithinWindow(value, nowMs, pastMs, futureMs)) return null;
	return new Date(parseStoredTimestamp(value as string) as number).toISOString();
}

function parseWindow(raw: unknown, nowMs: number): SupervisorRateLimitWindow | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const o = raw as Record<string, unknown>;
	const minutes = o.windowMinutes;
	const used = o.usedPercent;
	if (typeof minutes !== "number" || !Number.isInteger(minutes)) return null;
	if (minutes < 1 || minutes > WINDOW_MINUTES_MAX) return null;
	if (typeof used !== "number" || !Number.isFinite(used)) return null;
	return {
		windowMinutes: minutes,
		usedPercent: Math.round(Math.min(100, Math.max(0, used)) * 10) / 10,
		resetsAt: iso(o.resetsAt, nowMs, DAY_MS, 31 * DAY_MS),
	};
}

export function parseRateLimitsObject(
	value: unknown,
	nowMs = Date.now(),
): SupervisorRateLimits | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const o = value as Record<string, unknown>;
	const observedAt = iso(o.observedAt, nowMs, 7 * DAY_MS, 5 * 60_000);
	if (observedAt === null || !Array.isArray(o.windows)) return null;
	const windows: SupervisorRateLimitWindow[] = [];
	for (const raw of o.windows.slice(0, 8)) {
		const w = parseWindow(raw, nowMs);
		if (w && !windows.some((x) => x.windowMinutes === w.windowMinutes)) windows.push(w);
	}
	if (windows.length === 0) return null;
	return { observedAt, windows: windows.slice(0, MAX_WINDOWS) };
}

export function parseRateLimits(body: HeartbeatBody, nowMs = Date.now()): RateLimitsChange {
	if (body.kind !== "object" || !Object.hasOwn(body.value, "codexRateLimits")) {
		return { kind: "leave" };
	}
	const parsed = parseRateLimitsObject(body.value.codexRateLimits, nowMs);
	return parsed ? { kind: "set", value: parsed } : { kind: "leave" };
}

/** The stored column's text as limits, or null when there is none or it is not valid. */
export function rateLimitsOf(row: object): SupervisorRateLimits | null {
	const text = (row as { codexRateLimits?: unknown }).codexRateLimits;
	if (typeof text !== "string") return null;
	try {
		return parseRateLimitsObject(JSON.parse(text), Date.now());
	} catch {
		return null;
	}
}
