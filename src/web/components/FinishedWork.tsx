import { useId } from "react";
import { RECENT_WINDOWS, type RecentWindow } from "../../shared/session-state.js";
import type { Session } from "../../shared/types.js";
import type { SessionIntelligence } from "../lib/api.js";
import { fullLocalTime, groupByDay, sectionTimeLabel } from "../lib/day-groups.js";
import type { OwnerChipModel } from "../lib/owner-chip.js";
import { cn } from "../lib/utils.js";
import { recentEmptyState } from "../pages/dashboard-recent-empty.js";
import { RECENT_WINDOW_LABEL, recentOlderNote } from "../pages/dashboard-recent.js";
import { SessionCard } from "./SessionCard.js";

/**
 * The finished-work views of the Current dashboard (Recent and Completed), one lazy
 * chunk: the day sections, the Recent window control and the empty Recent tab.
 * Classic and the Active tab never load it.
 */

/**
 * Finished work by day: one section per day for the past week (Today, Yesterday,
 * Tuesday, Dec 29), then one per month. Cards stay in time order, newest first,
 * whatever their pin or status, and each says the time of day it was last active
 * and how long it ran. A section's count is shown once every session of it is in.
 */
export function DayGroupedGrid({
	sessions,
	allLoaded,
	intelligence,
	chipFor,
	interactionHandlers,
}: {
	sessions: Session[];
	allLoaded: boolean;
	intelligence: Record<string, SessionIntelligence | undefined>;
	chipFor: (session: Session) => OwnerChipModel | null;
	interactionHandlers: Record<string, unknown>;
}) {
	const headingBase = useId();
	const sections = groupByDay(sessions, { nowMs: Date.now(), allLoaded });
	return (
		<div className="space-y-5 md:space-y-6" {...interactionHandlers}>
			{sections.map((section, i) => {
				const headingId = `${headingBase}-${i}`;
				const n = section.sessions.length;
				return (
					<section key={section.key} aria-labelledby={headingId}>
						<div className="mb-3 flex items-baseline gap-2">
							<h3 id={headingId} className="text-sm font-semibold text-foreground">
								{section.label}
							</h3>
							{section.complete && (
								<span className="text-xs text-muted-foreground tabular-nums">
									{n} {n === 1 ? "session" : "sessions"}
								</span>
							)}
						</div>
						<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 md:gap-4">
							{section.sessions.map((session) => (
								<SessionCard
									key={session.sessionId}
									session={session}
									intelligence={intelligence[session.sessionId]}
									ownerChip={chipFor(session)}
									hideMarkSeen
									timeLabel={sectionTimeLabel(session, section.kind)}
									timeTitle={`Last active ${fullLocalTime(session.lastActivityAt)} · started ${fullLocalTime(session.startedAt)}`}
								/>
							))}
						</div>
					</section>
				);
			})}
		</div>
	);
}

/**
 * The Recent tab's window: three toggle buttons in one group (24 hours · 7 days ·
 * 30 days). Buttons, not a tablist: the tabs above are the page's only tablist.
 * 44px tall on a phone; the three full labels fit a 320px screen.
 */
export function RecentWindowControl({
	value,
	onChange,
}: {
	value: RecentWindow;
	onChange: (window: RecentWindow) => void;
}) {
	return (
		<fieldset className="inline-flex shrink-0 items-center rounded-lg border border-border bg-muted p-0.5">
			<legend className="sr-only">Finished in the last</legend>
			{RECENT_WINDOWS.map((window) => {
				const pressed = window === value;
				const label = RECENT_WINDOW_LABEL[window];
				return (
					<button
						key={window}
						type="button"
						aria-pressed={pressed}
						onClick={() => {
							if (!pressed) onChange(window);
						}}
						className={cn(
							"min-h-[44px] min-w-[44px] rounded-md px-3 text-xs font-medium tabular-nums transition-colors md:min-h-[28px]",
							"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
							pressed
								? "bg-background text-foreground shadow-sm"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{label}
					</button>
				);
			})}
		</fieldset>
	);
}

const ACTION_CLASS =
	"min-h-[44px] rounded-md border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** An empty Recent tab: what it means, and the two ways out (a wider window, everything finished). */
export function RecentEmptyState({
	window,
	search,
	completedTotal,
	onWiden,
	onSeeAllCompleted,
}: {
	window: RecentWindow;
	search: string;
	completedTotal: number | undefined;
	onWiden: (window: RecentWindow) => void;
	onSeeAllCompleted: () => void;
}) {
	const state = recentEmptyState({ window, search, completedTotal });
	const widen = state.widen;
	return (
		<div className="flex flex-col items-center justify-center px-4 py-16 text-center">
			<p className="mb-1 text-lg font-medium text-foreground">{state.heading}</p>
			<p className="max-w-md text-sm text-hint">{state.body}</p>
			<div className="mt-4 flex flex-wrap items-center justify-center gap-2">
				{widen && (
					<button type="button" onClick={() => onWiden(widen)} className={ACTION_CLASS}>
						Show the last {RECENT_WINDOW_LABEL[widen]}
					</button>
				)}
				{state.seeAllCompleted && (
					<button type="button" onClick={onSeeAllCompleted} className={ACTION_CLASS}>
						See all completed
					</button>
				)}
			</div>
		</div>
	);
}

/** Under a complete Recent list: how many older finished sessions the Completed tab holds, and the way there. */
export function RecentOlderNote({
	window,
	recent,
	completed,
	onShow,
}: {
	window: RecentWindow;
	recent: number | undefined;
	completed: number | undefined;
	onShow: () => void;
}) {
	const note = recentOlderNote({ window, recent, completed });
	if (!note) return null;
	return (
		<p className="mt-4 text-center text-xs text-hint">
			{note}{" "}
			<button
				type="button"
				onClick={onShow}
				className="min-h-[44px] rounded font-medium text-primary underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
			>
				Show them
			</button>
		</p>
	);
}
