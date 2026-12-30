/** The session link focus should go to after `closedId` is closed: the one that takes its place, else the one before it. */
export function neighbourAfterClose(ids: readonly string[], closedId: string): string | null {
	const index = ids.indexOf(closedId);
	if (index < 0) return null;
	const remaining = ids.filter((id) => id !== closedId);
	return remaining[index] ?? remaining[index - 1] ?? null;
}

/**
 * Puts focus somewhere sensible after a session is closed in the open-sessions row (the closed button is gone).
 * Waits for the route and the row to settle, then tries the neighbour's link; if there is no such link (the
 * row went away, as the Current layout's does with one session left), the page header, else the main region.
 */
export function focusAfterTabClose(neighbourId: string | null): void {
	const find = (): HTMLElement | null => {
		if (neighbourId !== null) {
			const link = [
				...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Open sessions"] a'),
			].find((a) => a.getAttribute("href") === `/sessions/${encodeURIComponent(neighbourId)}`);
			if (link) return link;
		}
		return (
			document.getElementById("session-header") ??
			document.querySelector<HTMLElement>("main") ??
			null
		);
	};
	// Two frames: the navigation and the row's removal both land after the click handler returns.
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			const target = find();
			if (!target) return;
			if (!target.hasAttribute("tabindex") && target.tagName === "MAIN") target.tabIndex = -1;
			target.focus();
		}),
	);
}
