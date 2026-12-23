/**
 * A counter the usage aggregate's cache is fenced by (AGEN-164, review A1). Anything that changes who may read
 * which session's usage bumps it: an owner change, a claim, a mode switch, a user or key disable (all of which
 * call `requestWsRevalidation`, observed by the aggregate), a session delete and a usage reset. A cached answer
 * built under an older value is a miss, so access taken away is never answered from memory.
 * A leaf on purpose, so writers can import it without importing the aggregate.
 */
let version = 0;

export function bumpUsageAccessVersion(): void {
	version += 1;
}

export function usageAccessVersion(): number {
	return version;
}
