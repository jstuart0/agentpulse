import { Link } from "react-router-dom";
import { useOpenSessionTabs } from "../hooks/useOpenSessionTabs.js";
import { getSessionMode, projectColor } from "../lib/utils.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiPrefsStore } from "../stores/ui-prefs-store.js";

/** The open-session strip: links to the sessions opened so far, each with its own close button (it is navigation, not a tab list: no tab owns a panel). */
export function SessionTabs() {
	const { tabs, currentSessionId, closeTab, closeTabWithFocus } = useOpenSessionTabs();
	const projectColorsEnabled = useUiPrefsStore((s) => s.projectColors);
	// Tabs persisted before `cwd` was added to OpenTab don't carry the
	// path. Fall back to the live session store so the color tint still
	// works on existing installs without requiring the user to close +
	// reopen every tab.
	const sessions = useSessionStore((s) => s.sessions);
	const sessionCwd = (sessionId: string): string | null => {
		return sessions.find((s) => s.sessionId === sessionId)?.cwd ?? null;
	};

	if (tabs.length === 0) return null;

	return (
		<nav
			aria-label="Open sessions"
			className="flex-shrink-0 z-20 surface-glass border-b border-border"
		>
			<ul
				className="flex items-stretch overflow-x-auto px-1 md:px-2"
				style={{ scrollbarWidth: "thin" }}
			>
				{tabs.map((tab) => {
					const modeStyle = getSessionMode({
						managedSession: tab.managedState ? { managedState: tab.managedState } : null,
					});
					const active = tab.sessionId === currentSessionId;
					const color = projectColorsEnabled
						? projectColor(tab.cwd ?? sessionCwd(tab.sessionId))
						: null;
					// Every tab — active or inactive — gets the project tint
					// so the strip groups visually by repo. Active still
					// stands out via the bottom accent bar (rendered below)
					// and font-weight on the label.
					const tabStyle = color ? { backgroundColor: color.bg } : undefined;
					return (
						<li
							key={tab.sessionId}
							onMouseDown={(e) => {
								if (e.button === 1) {
									e.preventDefault();
									closeTab(tab.sessionId);
								}
							}}
							style={tabStyle}
							className={`group relative flex items-center flex-shrink-0 transition-colors border-r border-border/60 ${
								active
									? tabStyle
										? "text-foreground"
										: "bg-background text-foreground"
									: tabStyle
										? "text-muted-foreground hover:text-foreground"
										: "text-muted-foreground hover:bg-card/60 hover:text-foreground"
							}`}
						>
							<span
								className={`absolute left-0 top-0 bottom-0 w-[3px] ${modeStyle.barClass}`}
								aria-hidden="true"
							/>
							<span
								aria-hidden="true"
								className={`absolute left-0 right-0 bottom-0 h-[2px] transition-opacity ${active ? "bg-primary opacity-100" : "bg-transparent opacity-0"}`}
							/>
							<Link
								to={`/sessions/${tab.sessionId}`}
								aria-current={active ? "page" : undefined}
								title={tab.displayName}
								className={`flex min-h-11 items-center pl-3 pr-1.5 py-2 text-xs font-mono max-w-[9rem] md:min-h-8 md:max-w-[11rem] focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${active ? "font-semibold" : ""}`}
							>
								<span className="truncate">{tab.displayName}</span>
							</Link>
							<button
								type="button"
								onClick={() => closeTabWithFocus(tab.sessionId)}
								aria-label={`Close ${tab.displayName}`}
								className="flex min-h-11 min-w-11 items-center justify-center rounded text-muted-foreground/70 hover:text-foreground hover:bg-muted/60 opacity-60 group-hover:opacity-100 transition-opacity md:min-h-8 md:min-w-8"
							>
								<svg
									className="w-3 h-3"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth={2.2}
								>
									<path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
								</svg>
							</button>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}
