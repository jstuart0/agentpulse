import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { WorkspaceTabId } from "../../../lib/session-summary-core.js";
import { cn } from "../../../lib/utils.js";
import { TAB_TARGET_CLASS, type TabSpec, Tabs } from "../../Tabs.js";
import {
	WORKSPACE_TAB_PREFIX,
	type WorkspaceTabInputs,
	workspaceTabEntries,
} from "../workspace-tabs.js";
import { splitTabs, tabCapacity } from "./tab-layout.js";
import { useDismiss, useFocusFirstOnOpen } from "../../../hooks/useDismiss.js";

const TAB_BASE =
	"inline-flex shrink-0 items-center gap-2 border-b-2 px-3 text-xs font-medium transition-colors";
export const TAB_SELECTED = "border-primary text-foreground";
export const TAB_IDLE = "border-transparent text-muted-foreground hover:text-foreground";

/** The window's width, as the bar reads it (one update per width class, not per pixel). */
function useTabCapacity(): number {
	const read = () => tabCapacity(typeof window === "undefined" ? 0 : window.innerWidth);
	const [capacity, setCapacity] = useState(read);
	useEffect(() => {
		const onResize = () => setCapacity(read());
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	return capacity;
}

/**
 * The Current layout's one tab bar (H1): underlined tabs, at most 8, and the ones that don't fit by priority
 * (Activity, Overview, Changes, Summary stay longest) under "More". The tab showing is never under More.
 */
export function CurrentTabBar(
	props: WorkspaceTabInputs & {
		active: WorkspaceTabId | null;
		onSelect: (tab: WorkspaceTabId) => void;
	},
) {
	const { active, onSelect } = props;
	const capacity = useTabCapacity();
	const { visible, overflow } = splitTabs(workspaceTabEntries(props), capacity, active);
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLFieldSetElement>(null);
	const panelId = useId();
	const close = useCallback(() => setOpen(false), []);
	useDismiss(open, box, close, trigger);
	useFocusFirstOnOpen(open, panel);

	const tabs: TabSpec[] = visible.map((t) => ({
		id: t.id,
		ariaLabel: t.ariaLabel,
		content: (
			<>
				<span>{t.label}</span>
				{t.badge ? (
					<span className="rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">
						{t.badge}
					</span>
				) : null}
			</>
		),
	}));
	return (
		<div className="flex items-stretch border-t border-border/70 px-3 md:px-6">
			<Tabs
				idPrefix={WORKSPACE_TAB_PREFIX}
				label="Session sections"
				tabs={tabs}
				active={active}
				onSelect={(id) => onSelect(id as WorkspaceTabId)}
				className="flex min-w-0 flex-nowrap items-stretch overflow-x-auto"
				tabClassName={(selected) => cn(TAB_BASE, selected ? TAB_SELECTED : TAB_IDLE)}
			/>
			{overflow.length > 0 ? (
				<div ref={box} className="relative flex items-stretch">
					<button
						type="button"
						id="session-more-tabs"
						ref={trigger}
						aria-expanded={open}
						aria-controls={open ? panelId : undefined}
						onClick={() => setOpen((v) => !v)}
						className={cn(TAB_BASE, TAB_TARGET_CLASS, TAB_IDLE)}
					>
						More
						<ChevronDown className="h-3 w-3" aria-hidden="true" />
					</button>
					{open ? (
						<fieldset
							id={panelId}
							ref={panel}
							className="absolute right-0 top-full z-30 m-0 mt-1 min-w-[10rem] rounded-md border border-border bg-card px-0 py-1 text-xs shadow-lg"
						>
							<legend className="sr-only">More sections</legend>
							{overflow.map((t) => (
								<button
									key={t.id}
									type="button"
									onClick={() => {
										onSelect(t.id);
										setOpen(false);
										trigger.current?.focus();
									}}
									className="block min-h-11 w-full px-3 text-left text-foreground hover:bg-muted md:min-h-8"
								>
									{t.label}
								</button>
							))}
						</fieldset>
					) : null}
				</div>
			) : null}
		</div>
	);
}
