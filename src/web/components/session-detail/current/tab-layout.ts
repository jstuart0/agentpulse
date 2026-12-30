import type { WorkspaceTabId } from "../../../lib/session-summary-core.js";
import type { WorkspaceTabEntry } from "../workspace-tabs.js";

/** Which tabs keep a place on the bar as it narrows: the first ones here stay, the rest go under "More". */
export const TAB_PRIORITY: readonly WorkspaceTabId[] = [
	"activity",
	"overview",
	"changes",
	"summary",
	"notes",
	"instructions",
	"launch",
	"ai",
];

/** The bar holds at most 8 tabs (Changes counts); how many fit by width: phones 4, up to a wide desktop 6, then all. */
export const MAX_TABS = 8;
export function tabCapacity(width: number): number {
	if (!(width > 0)) return MAX_TABS;
	if (width < 768) return 4;
	if (width < 1280) return 6;
	return MAX_TABS;
}

/**
 * Splits the tabs into those on the bar and those under "More". The bar keeps the highest-priority ones, in the
 * bar's usual order, and always the tab showing: it takes the place of the lowest-priority tab that was kept.
 */
export function splitTabs(
	entries: readonly WorkspaceTabEntry[],
	capacity: number,
	active: WorkspaceTabId | null,
): { visible: WorkspaceTabEntry[]; overflow: WorkspaceTabEntry[] } {
	if (entries.length <= capacity) return { visible: [...entries], overflow: [] };
	const rank = (e: WorkspaceTabEntry) => TAB_PRIORITY.indexOf(e.id);
	const kept = [...entries].sort((a, b) => rank(a) - rank(b)).slice(0, capacity);
	const showing = entries.find((e) => e.id === active);
	if (showing && !kept.includes(showing)) kept[kept.length - 1] = showing;
	const keptIds = new Set(kept.map((e) => e.id));
	return {
		visible: entries.filter((e) => keptIds.has(e.id)),
		overflow: entries.filter((e) => !keptIds.has(e.id)),
	};
}
