import { create } from "zustand";
import { pinnedRowKey, readFlag, writeFlag } from "./session-list/nav-prefs.js";

/**
 * The pinned-sessions row (H1/H6): the open sessions as an optional row of links. Whether it shows is the
 * viewer's own choice, remembered per viewer. Before a choice exists it is decided once, when the viewer's
 * restored tabs are adopted: on for someone coming back to more than one open session (told once), off otherwise.
 */
export interface PinnedRowDecision {
	on: boolean;
	/** Write the decision down so it is made only once. */
	remember: boolean;
	/** Say once that the row is there and how to turn it off. */
	tell: boolean;
}

export function decidePinnedRow(stored: boolean | null, restoredTabs: number): PinnedRowDecision {
	if (stored !== null) return { on: stored, remember: false, tell: false };
	const on = restoredTabs > 1;
	return { on, remember: true, tell: on };
}

/** The row is drawn only while it is on and there is more than one session to link to. */
export function showsPinnedRow(on: boolean | null, openCount: number): boolean {
	return on === true && openCount > 1;
}

export const PINNED_ROW_TOLD =
	"Your open sessions are now a row of links under the page header. You can turn the row off in Settings, under Appearance.";

interface PinnedRowPref {
	viewer: string | null | undefined;
	/** null: not decided yet. */
	on: boolean | null;
	load: (viewer: string | null) => void;
	set: (on: boolean) => void;
}

export const usePinnedRowPref = create<PinnedRowPref>((set, get) => ({
	viewer: undefined,
	on: null,
	load: (viewer) => {
		if (get().viewer === viewer) return;
		set({ viewer, on: readFlag(pinnedRowKey(viewer)) });
	},
	set: (on) => {
		const { viewer } = get();
		if (viewer !== undefined) writeFlag(pinnedRowKey(viewer), on);
		set({ on });
	},
}));
