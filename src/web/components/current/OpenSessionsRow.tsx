import { X } from "lucide-react";
import { Link } from "react-router-dom";
import { useOpenSessionTabs } from "../../hooks/useOpenSessionTabs.js";

/** Shown only while the strip would help: with one session open there is nothing to switch to. */
export function showsOpenSessionsRow(openCount: number): boolean {
	return openCount > 1;
}

/**
 * The Current layout's open-session row (UI usability campaign, H1): a quiet row of links, below the section
 * tab bar in weight. It is navigation, not a tab bar: no tablist, smaller type, each session a link with its
 * own close button. Hidden while one session is open.
 */
export function OpenSessionsRow() {
	const { tabs, currentSessionId, closeTabWithFocus } = useOpenSessionTabs();
	if (!showsOpenSessionsRow(tabs.length)) return null;
	return (
		<nav
			aria-label="Open sessions"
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
