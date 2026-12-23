import { type KeyboardEvent, useRef } from "react";

export type AnalysisTabId = "reports" | "worklog";

export const TAB_IDS: Record<AnalysisTabId, { tab: string; panel: string }> = {
	reports: { tab: "analysis-tab-reports", panel: "analysis-panel-reports" },
	worklog: { tab: "analysis-tab-worklog", panel: "analysis-panel-worklog" },
};

/** The next tab for an arrow, Home or End key, or null for any other key. */
export function nextTab(
	order: readonly AnalysisTabId[],
	current: AnalysisTabId,
	key: string,
): AnalysisTabId | null {
	const at = order.indexOf(current);
	if (key === "ArrowRight") return order[(at + 1) % order.length] ?? null;
	if (key === "ArrowLeft") return order[(at - 1 + order.length) % order.length] ?? null;
	if (key === "Home") return order[0] ?? null;
	if (key === "End") return order[order.length - 1] ?? null;
	return null;
}

/** A tab list with the full pattern: one tab stop, arrows move and select, each tab names its panel. */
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
	const refs = useRef(new Map<AnalysisTabId, HTMLButtonElement>());
	const order = tabs.map((t) => t.id);

	function onKeyDown(e: KeyboardEvent) {
		const next = nextTab(order, active, e.key);
		if (!next) return;
		e.preventDefault();
		onSelect(next);
		refs.current.get(next)?.focus();
	}

	return (
		<div role="tablist" aria-label={label} className="flex gap-2" onKeyDown={onKeyDown}>
			{tabs.map((t) => (
				<button
					key={t.id}
					ref={(el) => {
						if (el) refs.current.set(t.id, el);
					}}
					type="button"
					role="tab"
					id={TAB_IDS[t.id].tab}
					aria-selected={active === t.id}
					aria-controls={TAB_IDS[t.id].panel}
					tabIndex={active === t.id ? 0 : -1}
					onClick={() => onSelect(t.id)}
					className={`text-xs px-3 py-2 rounded border border-border min-h-[44px] ${
						active === t.id ? "bg-muted font-medium" : "bg-background hover:bg-muted"
					}`}
				>
					{t.label}
				</button>
			))}
		</div>
	);
}
