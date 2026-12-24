/**
 * In-process counters for the usage paths (reset on restart), surfaced on GET /api/v1/health as
 * `ingestUsage`. Reasons a report was not stored live here and never in a response body (parent Decision 1).
 */
const names = [
	"recorded",
	"invalidBody",
	"entryRefused",
	"refused",
	"unknownSession",
	"fork",
	"agentNotAccepted",
	"managed",
	"foreignKey",
	"attributionChanged",
	"sourceConflict",
	"capDropped",
	"rateLimited",
	"sessionRateLimited",
	"aggregateDegraded",
	"ingestRowsSuperseded",
	"sessionNotOwned",
] as const;

export type UsageCounterName = (typeof names)[number];

const counts = Object.fromEntries(names.map((n) => [n, 0])) as Record<UsageCounterName, number>;

export function bumpUsageCounter(name: UsageCounterName, by = 1): void {
	if (by > 0) counts[name] += by;
}

export function getIngestUsageCounters(): Record<UsageCounterName, number> {
	return { ...counts };
}

/** Tests only. */
export function resetUsageCountersForTest(): void {
	for (const n of names) counts[n] = 0;
}
