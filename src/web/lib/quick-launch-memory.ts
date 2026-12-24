import {
	PENDING_TTL_MS,
	type PendingAttempt,
	type PendingStorage,
	clearPending,
	readPending,
} from "../../shared/quick-launch-pending.js";
import { hasPendingQuickLaunch, sessionStorageOrNull } from "./quick-launch-pending-check.js";
import { forgetQuickLaunchMemory, memory } from "./quick-launch-state.js";

export function readAnyPending(
	storage: PendingStorage | null,
	viewer: string,
	now: number,
): { entry: PendingAttempt; saved: boolean } | null {
	const stored = storage ? readPending(storage, viewer, now) : null;
	if (stored) return { entry: stored, saved: true };
	const held = memory.unsaved.get(viewer);
	if (held && now - held.savedAt < PENDING_TTL_MS) return { entry: held, saved: false };
	memory.unsaved.delete(viewer);
	return null;
}

export function clearAnyPending(storage: PendingStorage | null, viewer: string): void {
	if (storage) clearPending(storage, viewer);
	memory.unsaved.delete(viewer);
}

export { forgetQuickLaunchMemory, hasPendingQuickLaunch, memory, sessionStorageOrNull };
