import { Tabs, nextTabId, panelDomId, tabDomId } from "../Tabs.js";

export type AnalysisTabId = "reports" | "worklog";

const PREFIX = "analysis";
const idsFor = (id: AnalysisTabId) => ({
	tab: tabDomId(PREFIX, id),
	panel: panelDomId(PREFIX, id),
});
export const TAB_IDS: Record<AnalysisTabId, { tab: string; panel: string }> = {
	reports: idsFor("reports"),
	worklog: idsFor("worklog"),
};

/** The next tab for an arrow, Home or End key, or null for any other key. */
export function nextTab(
	order: readonly AnalysisTabId[],
	current: AnalysisTabId,
	key: string,
): AnalysisTabId | null {
	return nextTabId(order, current, key) as AnalysisTabId | null;
}

/** The analysis page's tab list: the shared `Tabs` (arrows move and select, each tab names its panel). */
export function AnalysisTabs({
	label,
	tabs,
	active,
	onSelect,
}: {
	label: string;
	tabs: ReadonlyArray<{ id: AnalysisTabId; label: string }>;
	active: AnalysisTabId;
	onSelect: (id: AnalysisTabId) => void;
}) {
	return (
		<Tabs
			idPrefix={PREFIX}
			label={label}
			tabs={tabs.map((t) => ({ id: t.id, content: t.label }))}
			active={active}
			onSelect={(id) => onSelect(id as AnalysisTabId)}
			className="flex gap-2"
			tabClassName={(selected) =>
				`text-xs px-3 py-2 rounded border border-border ${
					selected ? "bg-muted font-medium" : "bg-background hover:bg-muted"
				}`
			}
		/>
	);
}
