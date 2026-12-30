import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { type RefObject, useCallback, useId, useMemo, useRef, useState } from "react";
import type { SessionEvent } from "../../../../shared/types.js";
import { useDismiss, useFocusFirstOnOpen } from "../../../hooks/useDismiss.js";
import { cn } from "../../../lib/utils.js";
import { TAB_TARGET_CLASS } from "../../Tabs.js";
import type { TimelineMode } from "../TimelineView.js";
import {
	ADVANCED_VIEWS,
	type ActivityFilters,
	PRIMARY_VIEWS,
	changedFilterCount,
	hiddenToolRowCount,
	hiddenToolRowsText,
	isAdvancedView,
	moreViewsLabel,
	toolsImplied,
} from "./activity-toolbar-view.js";

export interface ActivityToolbarProps extends ActivityFilters {
	mode: TimelineMode;
	onModeChange: (mode: TimelineMode) => void;
	onToggleTools: () => void;
	onToggleNoisyTools: () => void;
	onToggleSystem: () => void;
	/** Set on a continued session: Tools and Noisy are off, and this says why. */
	toolsOffReason: string | null;
	allEvents: SessionEvent[];
}

const CONTROL = `inline-flex items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors md:px-3 ${TAB_TARGET_CLASS}`;
export const TOOLBAR_CONTROL_CLASS = CONTROL;
const IDLE = "text-muted-foreground hover:bg-muted hover:text-foreground";
const SELECTED = "bg-primary text-primary-foreground";

function usePopup() {
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLElement>(null);
	const id = useId();
	const close = useCallback(() => setOpen(false), []);
	useDismiss(open, box, close, trigger);
	useFocusFirstOnOpen(open, panel);
	return { open, setOpen, box, trigger, panel, id, close };
}

/**
 * The Current layout's Activity toolbar (H1): the view as a segmented control (Prompts, Conversation, Progress),
 * the advanced views under "More views" (which names the one chosen), the filters in a popover with a count, and
 * an inline "N tool rows hidden · Show". It sits in the sticky header and drives the page's own mode and
 * filter state: nothing here is state of its own except which popup is open. On a phone the view and an
 * icon-and-count Filters button share one row, and the hidden-rows text takes a second line only while there is
 * something to say. Both popups are disclosures (a button, then plain buttons or checkboxes), not menus.
 */
export function ActivityToolbar(props: ActivityToolbarProps) {
	const { mode, onModeChange, toolsOffReason } = props;
	const more = usePopup();
	const filters = usePopup();
	const filterState: ActivityFilters = {
		showSystem: props.showSystem,
		showTools: props.showTools,
		showNoisyTools: props.showNoisyTools,
	};
	const changed = changedFilterCount(filterState);
	const hidden = useMemo(
		() => (toolsOffReason === null ? hiddenToolRowCount(props.allEvents, mode, filterState) : 0),
		// biome-ignore lint/correctness/useExhaustiveDependencies: filterState is rebuilt from these
		[
			props.allEvents,
			mode,
			props.showSystem,
			props.showTools,
			props.showNoisyTools,
			toolsOffReason,
		],
	);
	const advanced = isAdvancedView(mode);

	return (
		<div
			data-activity-toolbar=""
			className="flex flex-wrap items-center gap-x-1 border-t border-border/70 px-3 py-1 md:gap-x-3 md:px-6 md:py-1.5"
		>
			<div className="flex items-center gap-1">
				<fieldset className="m-0 flex min-w-0 items-center gap-1 border-0 p-0">
					<legend className="sr-only">Activity view</legend>
					{PRIMARY_VIEWS.map((v) => (
						<button
							key={v.mode}
							type="button"
							aria-pressed={mode === v.mode}
							onClick={() => onModeChange(v.mode)}
							className={cn(CONTROL, mode === v.mode ? SELECTED : IDLE)}
						>
							{v.label}
						</button>
					))}
				</fieldset>
				<div ref={more.box} className="relative">
					<button
						type="button"
						ref={more.trigger}
						aria-expanded={more.open}
						aria-controls={more.open ? more.id : undefined}
						aria-label={advanced ? `More views, ${moreViewsLabel(mode)} selected` : "More views"}
						onClick={() => more.setOpen((v) => !v)}
						className={cn(CONTROL, advanced ? SELECTED : IDLE)}
					>
						{moreViewsLabel(mode)}
						<ChevronDown className="h-3 w-3" aria-hidden="true" />
					</button>
					{more.open ? (
						<fieldset
							id={more.id}
							ref={more.panel as RefObject<HTMLFieldSetElement>}
							className="absolute left-0 top-full z-30 m-0 mt-1 min-w-[9rem] rounded-md border border-border bg-card px-0 py-1 text-xs shadow-lg"
						>
							<legend className="sr-only">More views</legend>
							{ADVANCED_VIEWS.map((v) => (
								<button
									key={v.mode}
									type="button"
									aria-pressed={mode === v.mode}
									onClick={() => {
										onModeChange(v.mode);
										more.close();
										more.trigger.current?.focus();
									}}
									className="block min-h-11 w-full px-3 text-left text-foreground hover:bg-muted md:min-h-8"
								>
									{v.label}
								</button>
							))}
						</fieldset>
					) : null}
				</div>
			</div>

			<div ref={filters.box} className="relative ml-auto md:ml-0">
				<button
					type="button"
					ref={filters.trigger}
					aria-expanded={filters.open}
					aria-controls={filters.open ? filters.id : undefined}
					onClick={() => filters.setOpen((v) => !v)}
					className={cn(CONTROL, "border border-border", IDLE)}
				>
					<SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
					<span className="sr-only md:not-sr-only">Filters</span>
					{changed > 0 ? (
						<span>
							<span className="hidden md:inline">· </span>
							{changed}
						</span>
					) : null}
				</button>
				{filters.open ? (
					<fieldset
						id={filters.id}
						ref={filters.panel as RefObject<HTMLFieldSetElement>}
						className="absolute right-0 top-full z-30 m-0 mt-1 w-56 min-w-0 rounded-md border border-border bg-card p-2 text-xs shadow-lg md:left-0 md:right-auto"
					>
						<legend className="sr-only">Filters</legend>
						<FilterCheck
							label="System events"
							checked={props.showSystem}
							disabled={mode === "prompts" || mode === "conversation"}
							onChange={props.onToggleSystem}
						/>
						<FilterCheck
							label="Tool calls"
							checked={props.showTools || toolsImplied(mode)}
							disabled={toolsOffReason !== null}
							title={toolsOffReason ?? undefined}
							onChange={props.onToggleTools}
						/>
						<FilterCheck
							label="Noisy tool calls"
							checked={props.showNoisyTools}
							disabled={toolsOffReason !== null || !(props.showTools || toolsImplied(mode))}
							title={toolsOffReason ?? undefined}
							onChange={props.onToggleNoisyTools}
						/>
					</fieldset>
				) : null}
			</div>

			{toolsOffReason ? (
				<span className="w-full text-[11px] text-muted-foreground md:w-auto">{toolsOffReason}</span>
			) : hidden > 0 ? (
				<span className="inline-flex w-full items-center gap-1 text-xs text-muted-foreground md:w-auto">
					{hiddenToolRowsText(hidden)} ·
					<button
						type="button"
						onClick={() => {
							props.onToggleTools();
							filters.trigger.current?.focus();
						}}
						className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-primary underline underline-offset-2 md:min-h-8 md:min-w-0"
					>
						Show
					</button>
				</span>
			) : null}
		</div>
	);
}

function FilterCheck(props: {
	label: string;
	checked: boolean;
	disabled: boolean;
	title?: string;
	onChange: () => void;
}) {
	return (
		<label
			title={props.title}
			className={cn(
				"flex min-h-11 items-center gap-2 rounded px-2 md:min-h-8",
				props.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-muted",
			)}
		>
			<input
				type="checkbox"
				checked={props.checked}
				disabled={props.disabled}
				onChange={props.onChange}
				className="h-4 w-4"
			/>
			{props.label}
		</label>
	);
}
