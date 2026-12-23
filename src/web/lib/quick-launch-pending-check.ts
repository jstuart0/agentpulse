import { PENDING_TTL_MS, quickLaunchKey } from "../../shared/quick-launch-key.js";
import type { PendingStorage } from "../../shared/quick-launch-keys.js";
import { memory } from "./quick-launch-state.js";

/** The dashboard's reminder reads this without the dialog's code; sign-out uses `quick-launch-state` alone. */
export function sessionStorageOrNull(): PendingStorage | null {
	try {
		return typeof window === "undefined" ? null : (window.sessionStorage ?? null);
	} catch {
		return null;
	}
}

/**
 * Is there a launch that may not have started? Read by the dashboard's reminder, so it only looks at the
 * saved time; the dialog does the full read (and removes an entry it can't use).
 */
export function hasPendingQuickLaunch(
	viewer: string,
	storage: PendingStorage | null = sessionStorageOrNull(),
	now = Date.now(),
): boolean {
	const fresh = (savedAt: unknown) =>
		typeof savedAt === "number" && now - savedAt < PENDING_TTL_MS && savedAt <= now + 60_000;
	if (fresh(memory.unsaved.get(viewer)?.savedAt)) return true;
	try {
		return fresh(
			(
				JSON.parse(storage?.getItem(quickLaunchKey(viewer)) ?? "null") as {
					savedAt?: unknown;
				} | null
			)?.savedAt,
		);
	} catch {
		return false;
	}
}
