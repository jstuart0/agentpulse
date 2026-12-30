/**
 * Every page that sits in the app shell (UI usability audit M5): the label of its nav item or menu entry (the
 * "tab"), the heading the page shows, and which of the two widths it uses. A page heading that only repeats the
 * tab name adds nothing, so in the Current layout it stays for screen readers and is not drawn.
 * Pure data and one rule, so `page-registry.test.ts` can check every page.
 */
export type PageKey =
	| "dashboard"
	| "search"
	| "inbox"
	| "digest"
	| "ask"
	| "analysis"
	| "projects"
	| "templates"
	| "hosts"
	| "setup"
	| "settings";

export interface PageEntry {
	/** The nav item or menu entry that opens the page. */
	tab: string;
	/** The page's own heading. */
	heading: string;
	/** `grid`: cards and tables. `wide`: lists with side detail (what Inbox, Digest and Analysis draw today). `reading`: text and forms. */
	width: "grid" | "wide" | "reading";
}

export const PAGE_REGISTRY: Record<PageKey, PageEntry> = {
	dashboard: { tab: "Dashboard", heading: "Dashboard", width: "grid" },
	search: { tab: "Search", heading: "Search", width: "reading" },
	inbox: { tab: "Inbox", heading: "Needs your attention", width: "wide" },
	digest: { tab: "Digest", heading: "Project digest", width: "wide" },
	ask: { tab: "Ask", heading: "Ask", width: "grid" },
	analysis: { tab: "Analysis", heading: "Analysis reports", width: "wide" },
	projects: { tab: "Projects", heading: "Projects", width: "reading" },
	templates: { tab: "Templates", heading: "Session Templates", width: "grid" },
	hosts: { tab: "Hosts", heading: "Hosts", width: "grid" },
	setup: { tab: "Setup", heading: "Setup", width: "reading" },
	settings: { tab: "Settings", heading: "Settings", width: "reading" },
};

const norm = (text: string) => text.trim().toLowerCase();

/** Whether the heading is drawn (it says something the tab doesn't) or only read by screen readers. */
export function headingIsVisible(page: PageKey): boolean {
	const entry = PAGE_REGISTRY[page];
	return norm(entry.heading) !== norm(entry.tab);
}

/**
 * The class an h1 gets in the Current layout. Below md the nav is a closed drawer, so the tab name isn't on
 * screen and the heading is the only title the page has: it is drawn there and hidden from md up, where the
 * sidebar already shows the tab.
 */
export function currentHeadingClass(page: PageKey, visibleClass: string): string {
	return headingIsVisible(page) ? visibleClass : `${visibleClass} md:sr-only`;
}

/**
 * The width a page's content uses. Reserved for Phase 5's PageShell (which will own the page's width and header
 * block); until then only AiGatedPage's notice reads it, so its width matches the page it stands in for.
 */
export const PAGE_WIDTH_CLASS: Record<PageEntry["width"], string> = {
	grid: "max-w-6xl",
	wide: "max-w-5xl",
	reading: "max-w-3xl",
};
