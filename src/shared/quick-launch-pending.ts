import { PENDING_TTL_MS, quickLaunchKey } from "./quick-launch-key.js";
/**
 * A pending quick-launch attempt (it survives the reload a failed fetch can cause), kept apart from the rest of
 * the quick-launch rules so the sign-out purge and the dashboard's reminder can read it without loading the
 * dialog's code.
 */
import { PENDING_KEY_PREFIX, type PendingStorage } from "./quick-launch-keys.js";
import type { QuickLaunchBody } from "./quick-launch.js";

export { PENDING_KEY_PREFIX, type PendingStorage, purgeAllPending } from "./quick-launch-keys.js";
export { PENDING_TTL_MS, quickLaunchKey } from "./quick-launch-key.js";

export interface PendingAttempt {
	content: string;
	id: string;
	body: QuickLaunchBody;
	savedAt: number;
}

function parsePending(raw: string | null): PendingAttempt | null {
	if (raw === null) return null;
	try {
		const v = JSON.parse(raw) as Partial<PendingAttempt> | null;
		if (
			!v ||
			typeof v.content !== "string" ||
			typeof v.id !== "string" ||
			typeof v.savedAt !== "number" ||
			!Number.isFinite(v.savedAt) ||
			!v.body ||
			typeof v.body !== "object"
		) {
			return null;
		}
		return { content: v.content, id: v.id, body: v.body, savedAt: v.savedAt };
	} catch {
		return null;
	}
}

/**
 * This viewer's pending attempt, if it is under an hour old. An expired entry, an unreadable one and every
 * other viewer's entry are removed on the way.
 */
export function readPending(
	storage: PendingStorage,
	viewer: string,
	now: number,
): PendingAttempt | null {
	// Browser storage can throw (private mode, a full quota, a policy): an unreadable store holds nothing.
	try {
		return readPendingUnchecked(storage, viewer, now);
	} catch {
		return null;
	}
}

function readPendingUnchecked(
	storage: PendingStorage,
	viewer: string,
	now: number,
): PendingAttempt | null {
	const own = quickLaunchKey(viewer);
	const keys: string[] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (key?.startsWith(PENDING_KEY_PREFIX)) keys.push(key);
	}
	let found: PendingAttempt | null = null;
	for (const key of keys) {
		if (key !== own) {
			storage.removeItem(key);
			continue;
		}
		const entry = parsePending(storage.getItem(key));
		if (entry && now - entry.savedAt < PENDING_TTL_MS && entry.savedAt <= now + 60_000)
			found = entry;
		else storage.removeItem(key);
	}
	return found;
}

/** Keeps the attempt for a reload. False when the browser wouldn't take it (the caller then says so). */
export function writePending(
	storage: PendingStorage,
	viewer: string,
	attempt: PendingAttempt,
): boolean {
	try {
		storage.setItem(quickLaunchKey(viewer), JSON.stringify(attempt));
		return true;
	} catch {
		return false;
	}
}

export function clearPending(storage: PendingStorage, viewer: string): void {
	try {
		storage.removeItem(quickLaunchKey(viewer));
	} catch {
		// nothing was stored that we could remove
	}
}
