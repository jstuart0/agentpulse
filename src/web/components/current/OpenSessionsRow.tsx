import { X } from "lucide-react";
import { useEffect } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useOpenSessionTabs } from "../../hooks/useOpenSessionTabs.js";
import { useTabsStore } from "../../stores/tabs-store.js";
import { useUserStore } from "../../stores/user-store.js";
import {
	PINNED_ROW_TOLD,
	decidePinnedRow,
	showsPinnedRow,
	usePinnedRowPref,
} from "./pinned-row.js";

/** Shown only while the strip would help: with one session open there is nothing to switch to. */
export function showsOpenSessionsRow(openCount: number): boolean {
	return openCount > 1;
}

/**
 * Loads this viewer's choice, and makes it once when the viewer's tabs are adopted and nothing was chosen yet
 * (see decidePinnedRow). Mounted for the life of the Current layout, so the decision doesn't wait for the row.
 */
function usePinnedRowDecision() {
	const viewer = useUserStore((s) => s.userId);
	const restored = useTabsStore((s) => s.restored);
	const load = usePinnedRowPref((s) => s.load);
	useEffect(() => load(viewer), [load, viewer]);
	useEffect(() => {
		if (restored === 0) return;
		const pref = usePinnedRowPref.getState();
		if (pref.on !== null) return;
		const decision = decidePinnedRow(pref.on, useTabsStore.getState().tabs.length);
		if (decision.remember) pref.set(decision.on);
		if (decision.tell) toast(PINNED_ROW_TOLD);
	}, [restored]);
}

/**
 * The Current layout's pinned-sessions row (UI usability campaign, H1): a quiet row of links, below the section
 * tab bar in weight. It is navigation, not a tab bar: no tablist, smaller type, each session a link with its
 * own close button. Optional (the viewer's choice) and hidden while one session is open.
 */
export function OpenSessionsRow() {
	usePinnedRowDecision();
	const on = usePinnedRowPref((s) => s.on);
	const { tabs, currentSessionId, closeTabWithFocus } = useOpenSessionTabs();
	if (!showsPinnedRow(on, tabs.length)) return null;
	return (
		<nav
			aria-label="Pinned sessions"
			className="flex-shrink-0 border-b border-border/60 bg-background"
		>
			<ul className="flex items-center overflow-x-auto px-2 md:px-4">
				{tabs.map((tab) => {
					const active = tab.sessionId === currentSessionId;
					return (
						<li key={tab.sessionId} className="flex flex-shrink-0 items-center">
							<Link
								to={`/sessions/${tab.sessionId}`}
								aria-current={active ? "page" : undefined}
								title={tab.displayName}
								className={`flex min-h-11 max-w-[10rem] items-center px-2 text-[11px] md:min-h-8 ${
									active
										? "font-medium text-foreground"
										: "text-muted-foreground hover:text-foreground"
								}`}
							>
								<span className="truncate">{tab.displayName}</span>
							</Link>
							<button
								type="button"
								onClick={() => closeTabWithFocus(tab.sessionId)}
								aria-label={`Close ${tab.displayName}`}
								className="flex min-h-11 min-w-11 items-center justify-center rounded text-muted-foreground/70 hover:text-foreground md:min-h-8 md:min-w-8"
							>
								<X className="h-3 w-3" aria-hidden="true" />
							</button>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}

/** Settings > Appearance, Current layout only: turn the pinned row on or off. */
export function PinnedRowToggle() {
	const viewer = useUserStore((s) => s.userId);
	const load = usePinnedRowPref((s) => s.load);
	const on = usePinnedRowPref((s) => s.on);
	const set = usePinnedRowPref((s) => s.set);
	useEffect(() => load(viewer), [load, viewer]);
	return (
		<label className="mt-4 flex min-h-11 items-start gap-2 text-sm text-foreground">
			<input
				type="checkbox"
				checked={on === true}
				onChange={(e) => set(e.target.checked)}
				className="mt-1"
			/>
			<span>
				Show open sessions as a row of links
				<span className="block text-xs text-muted-foreground">
					A quiet row under the page header, shown while more than one session is open.
				</span>
			</span>
		</label>
	);
}
