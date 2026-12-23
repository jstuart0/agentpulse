import type { PendingAttempt } from "../../shared/quick-launch-pending.js";
import type { QuickLaunchForm } from "../../shared/quick-launch.js";

/** What the New session dialog remembers between openings. Kept tiny so sign-out can clear it without loading the dialog. */
export const memory: {
	/** D15: the form lives in module memory for the page's life. Cleared after a stored launch and on sign-out. */
	remembered: { form: QuickLaunchForm } | null;
	/**
	 * Pending attempts the browser wouldn't keep (storage full, blocked, or absent), per viewer, for this page's
	 * life: closing and reopening the dialog still finds the request, so Start again reuses its id. A reload loses it.
	 */
	unsaved: Map<string, PendingAttempt>;
} = { remembered: null, unsaved: new Map() };

export function forgetQuickLaunchMemory(): void {
	memory.remembered = null;
	memory.unsaved.clear();
}

// Sign-out announces itself on the window instead of importing this module, so the entry chunk doesn't carry it.
if (typeof window !== "undefined") {
	window.addEventListener("agentpulse:sign-out", forgetQuickLaunchMemory);
}
