import { describe, expect, test } from "bun:test";
import { deriveRateLimitsView, windowLabel } from "./host-rate-limits-view.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const limits = (observedAt: string) => ({
	observedAt,
	windows: [
		{ windowMinutes: 300, usedPercent: 40, resetsAt: null },
		{ windowMinutes: 120, usedPercent: 3, resetsAt: null },
	],
});

describe("host rate limits", () => {
	test("fresh: no 'as of'; stale after 15 minutes: 'as of'; hidden after 7 days", () => {
		expect(deriveRateLimitsView(limits(at(60_000)), NOW)?.asOf).toBeNull();
		expect(deriveRateLimitsView(limits(at(16 * 60_000)), NOW)?.asOf).not.toBeNull();
		expect(deriveRateLimitsView(limits(at(8 * 86_400_000)), NOW)).toBeNull();
		expect(deriveRateLimitsView(undefined, NOW)).toBeNull();
	});
	test("labels: the two known windows by name, others by hours", () => {
		expect(windowLabel(300)).toBe("5-hour window");
		expect(windowLabel(10_080)).toBe("Weekly window");
		expect(windowLabel(120)).toBe("2 h window");
	});
});
