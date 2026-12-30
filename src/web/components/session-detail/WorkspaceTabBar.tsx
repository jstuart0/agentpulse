import type { WorkspaceTabId } from "../../lib/session-summary-core.js";
import { cn } from "../../lib/utils.js";
import { type TabSpec, Tabs, tabDomId } from "../Tabs.js";
import {
	WORKSPACE_TAB_PREFIX,
	type WorkspaceTabInputs,
	workspaceTabEntries,
} from "./workspace-tabs.js";

export interface WorkspaceTabBarProps extends WorkspaceTabInputs {
	/** The tab showing now; null while a `?tab=` link waits for availability. */
	active: WorkspaceTabId | null;
	onSelect: (tab: WorkspaceTabId) => void;
}

export function workspaceTabButtonId(tab: WorkspaceTabId): string {
	return tabDomId(WORKSPACE_TAB_PREFIX, tab);
}

const TAB_BASE =
	"inline-flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors";

/** The Classic layout's tab bar: filled tabs. Both layouts share `Tabs` and `workspaceTabEntries`. */
export function WorkspaceTabBar(props: WorkspaceTabBarProps) {
	const { active, onSelect } = props;
	const tabs: TabSpec[] = workspaceTabEntries(props).map((t) => ({
		id: t.id,
		ariaLabel: t.ariaLabel,
		content: (
			<>
				<span>{t.label}</span>
				{t.badge ? (
					<span
						className={cn(
							"rounded-full px-1.5 py-0.5 text-[10px]",
							active === t.id
								? "bg-primary-foreground/15 text-primary-foreground"
								: "bg-amber-500/10 text-amber-400",
						)}
					>
						{t.badge}
					</span>
				) : null}
			</>
		),
	}));
	return (
		<Tabs
			idPrefix={WORKSPACE_TAB_PREFIX}
			label="Session sections"
			tabs={tabs}
			active={active}
			onSelect={(id) => onSelect(id as WorkspaceTabId)}
			className="flex flex-nowrap items-center gap-1.5 overflow-x-auto md:flex-wrap md:gap-2"
			tabClassName={(selected) =>
				cn(
					TAB_BASE,
					selected
						? "bg-primary text-primary-foreground"
						: "text-muted-foreground hover:text-foreground hover:bg-muted",
				)
			}
		/>
	);
}
