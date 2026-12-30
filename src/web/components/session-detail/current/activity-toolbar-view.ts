import type { SessionEvent } from "../../../../shared/types.js";
import { type TimelineMode, getVisibleEvents } from "../TimelineView.js";

/** The three views of the history, in the segmented control; Terminal and Debug sit under "More views". */
export const PRIMARY_VIEWS: ReadonlyArray<{ mode: TimelineMode; label: string }> = [
	{ mode: "prompts", label: "Prompts" },
	{ mode: "conversation", label: "Conversation" },
	{ mode: "progress", label: "Progress" },
];
export const ADVANCED_VIEWS: ReadonlyArray<{ mode: TimelineMode; label: string }> = [
	{ mode: "terminal", label: "Terminal" },
	{ mode: "debug", label: "Debug" },
];

export function isAdvancedView(mode: TimelineMode): boolean {
	return ADVANCED_VIEWS.some((v) => v.mode === mode);
}

/** What "More views" says: its own name, or the advanced view that is chosen. */
export function moreViewsLabel(mode: TimelineMode): string {
	return ADVANCED_VIEWS.find((v) => v.mode === mode)?.label ?? "More views";
}

/** The three filters as the page holds them (the same state the Classic toggles use). */
export interface ActivityFilters {
	showSystem: boolean;
	showTools: boolean;
	showNoisyTools: boolean;
}

/** How many filters differ from the defaults (System on, Tools off, Noisy off): the number on the Filters button. */
export function changedFilterCount(f: ActivityFilters): number {
	return Number(!f.showSystem) + Number(f.showTools) + Number(f.showNoisyTools);
}

/** Tools are always shown in Terminal and Debug, whatever the toggle says. */
export const toolsImplied = (mode: TimelineMode) => mode === "terminal" || mode === "debug";

/** How many tool rows turning Tools on would add to what's shown now. */
export function hiddenToolRowCount(
	events: SessionEvent[],
	mode: TimelineMode,
	filters: ActivityFilters,
): number {
	if (filters.showTools || toolsImplied(mode)) return 0;
	return (
		getVisibleEvents(events, mode, true, filters.showNoisyTools, filters.showSystem).length -
		getVisibleEvents(events, mode, false, filters.showNoisyTools, filters.showSystem).length
	);
}

export function hiddenToolRowsText(count: number): string {
	return `${count} tool ${count === 1 ? "row" : "rows"} hidden`;
}
