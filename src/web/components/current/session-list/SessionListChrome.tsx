import { PanelLeft } from "lucide-react";
import { Suspense, lazy, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useMatch } from "react-router-dom";
import { useDialogFocusTrap } from "../../../hooks/useDialogFocusTrap.js";
import { api } from "../../../lib/api.js";
import { isAnyDialogOpen } from "../../../lib/dialog-open.js";
import { useDashboardScopeStore } from "../../../stores/dashboard-scope-store.js";
import {
	type SessionListMode,
	listVisible,
	modeForWidth,
	useSessionListStore,
} from "../../../stores/session-list-store.js";
import { useUserStore } from "../../../stores/user-store.js";
import { useListModeStore } from "../session-tree/list-mode.js";
import { SessionListPanel } from "./SessionListPanel.js";
import { listCollapsedKey, readFlag, writeFlag } from "./nav-prefs.js";
import { useSessionList } from "./useSessionList.js";

// The project tree is its own chunk: only a viewer who chose "Project tree" downloads it.
const SessionTreePanel = lazy(() => import("../session-tree/SessionTreePanel.js"));

/** Loads this viewer's choice of arrangement (By status or Project tree); the Settings control and the list share it. */
function useArrangement() {
	const viewerId = useUserStore((s) => s.userId);
	const load = useListModeStore((s) => s.load);
	useEffect(() => load(viewerId), [load, viewerId]);
	return useListModeStore((s) => s.arrangement);
}

/** Where focus goes when the list opens inline: its one tab stop (the tree's, else the page's own row or the first row), else the page. */
function focusListEntry(): void {
	const list = document.querySelector<HTMLElement>("[data-session-list]");
	const target =
		list?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
		list?.querySelector<HTMLElement>('a[aria-current="page"]') ??
		list?.querySelector<HTMLElement>("ul a[href]") ??
		list?.querySelector<HTMLElement>("input") ??
		document.querySelector<HTMLElement>("main");
	if (target && target.tagName === "MAIN" && !target.hasAttribute("tabindex")) {
		target.setAttribute("tabindex", "-1");
	}
	target?.focus({ preventScroll: true });
}

/** Opens or folds the list in the way its size calls for: inline folds (and is remembered), the others open and close. */
export function toggleSessionList(): void {
	const s = useSessionListStore.getState();
	// Focus inside the list would be lost with the list: park it on the page first (the toggle if it is drawn, else the heading).
	const inList = document.activeElement?.closest("[data-session-list]") != null;
	// Opened inline, the bar's button goes away (the list carries its own): focus moves into the list instead of the page body.
	const opensInline = s.mode === "inline" && s.inlineCollapsed;
	if (s.mode === "inline") s.setInlineCollapsed(!s.inlineCollapsed);
	else s.setOpen(!s.open);
	if (opensInline) {
		requestAnimationFrame(() => requestAnimationFrame(focusListEntry));
	} else if (inList) {
		requestAnimationFrame(() =>
			(
				document.querySelector<HTMLElement>("[data-session-list-trigger]") ??
				document.querySelector<HTMLElement>("main h1")
			)?.focus({ preventScroll: true }),
		);
	}
}

/** "Skip to page": leaves the list for the page content, closing a sheet or overlay on the way. */
function focusPage(): void {
	const main = document.querySelector<HTMLElement>("main");
	if (!main) return;
	if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
	main.focus({ preventScroll: true });
}

function useMode(): SessionListMode {
	const mode = useSessionListStore((s) => s.mode);
	const setMode = useSessionListStore((s) => s.setMode);
	useEffect(() => {
		const onResize = () => setMode(modeForWidth(window.innerWidth));
		onResize();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [setMode]);
	return mode;
}

/** Keeps the folded state per viewer: read when the viewer is known, written when it changes. */
function useCollapsedPref() {
	const viewerId = useUserStore((s) => s.userId);
	const setInlineCollapsed = useSessionListStore((s) => s.setInlineCollapsed);
	const loadedFor = useRef<string | null | undefined>(undefined);
	useEffect(() => {
		loadedFor.current = viewerId;
		setInlineCollapsed(readFlag(listCollapsedKey(viewerId)) ?? false);
	}, [viewerId, setInlineCollapsed]);
	useEffect(
		() =>
			useSessionListStore.subscribe((s, prev) => {
				if (s.inlineCollapsed !== prev.inlineCollapsed && loadedFor.current === viewerId) {
					writeFlag(listCollapsedKey(viewerId), s.inlineCollapsed);
				}
			}),
		[viewerId],
	);
}

/** The Sessions button and the active filter, above the page. Always mounted on session pages, so `[` works with the list folded. */
export function SessionListBar() {
	useMode();
	useCollapsedPref();
	const tree = useArrangement() === "tree";
	const visible = useSessionListStore(listVisible);
	const search = useDashboardScopeStore((s) => s.search.trim());
	const statusFilter = useDashboardScopeStore((s) => s.statusFilter);

	useEffect(() => {
		function onKeyDown(e: KeyboardEvent) {
			if (e.key !== "[" || e.metaKey || e.ctrlKey || e.altKey || isAnyDialogOpen()) return;
			const target = e.target as HTMLElement | null;
			const tag = target?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
				return;
			}
			e.preventDefault();
			toggleSessionList();
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, []);

	const inlineShown = useSessionListStore((st) => st.mode === "inline") && visible;
	// Drawn inline, the list's own header carries the hide control; the bar has nothing to add.
	if (inlineShown) return null;
	return (
		<div className="flex flex-shrink-0 items-center gap-3 border-b border-border/60 px-3 md:px-4">
			<button
				type="button"
				onClick={toggleSessionList}
				aria-expanded={visible}
				aria-keyshortcuts="["
				title={`${visible ? "Hide" : "Show"} sessions ( [ )`}
				data-session-list-trigger=""
				className="my-1 inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-3 text-sm font-medium text-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9"
			>
				<PanelLeft className="h-4 w-4" aria-hidden="true" />
				{visible ? "Hide sessions" : "Show sessions"}
			</button>
			{!tree && (search || statusFilter) && (
				<span className="truncate text-xs text-muted-foreground">
					Filtered
					{search ? ` by "${search}"` : ""}
					{statusFilter ? `${search ? ", " : " to "}${statusFilter}` : ""}
				</span>
			)}
		</div>
	);
}

/** The list itself: a sheet, an overlay or an inline column, by width. Mounted only on a session page. */
export function SessionListPane() {
	const mode = useSessionListStore((s) => s.mode);
	const visible = useSessionListStore(listVisible);
	const setOpen = useSessionListStore((s) => s.setOpen);
	const match = useMatch("/sessions/:sessionId");
	const currentId = match?.params.sessionId ?? null;
	const tree = useArrangement() === "tree";
	const { snapshot, controller, search } = useSessionList(visible && !tree);
	const statusFilter = useDashboardScopeStore((s) => s.statusFilter);
	const setSearch = useDashboardScopeStore((s) => s.setSearch);
	const typedSearch = useDashboardScopeStore((s) => s.search);
	const setStatusFilter = useDashboardScopeStore((s) => s.setStatusFilter);
	const headingId = useId();

	useEffect(() => {
		controller.setCurrent(
			currentId,
			currentId && !tree ? async (id) => (await api.getSession(id)).session : null,
		);
	}, [controller, currentId, tree]);

	if (!visible) return null;
	const onPick = () => {
		if (mode !== "inline") setOpen(false);
	};
	const skip = (
		<a
			href="#page"
			onClick={(e) => {
				e.preventDefault();
				onPick();
				requestAnimationFrame(focusPage);
			}}
			className="sr-only focus:not-sr-only focus:block focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:text-primary"
		>
			Skip to page
		</a>
	);
	const closeLabel = mode === "inline" ? "Hide sessions" : "Close sessions";
	const panel = tree ? (
		<Suspense fallback={null}>
			<SessionTreePanel
				headingId={headingId}
				onPick={onPick}
				onClose={toggleSessionList}
				closeLabel={closeLabel}
			/>
		</Suspense>
	) : (
		<SessionListPanel
			snapshot={snapshot}
			search={search}
			statusFilter={statusFilter}
			currentId={currentId}
			headingId={headingId}
			onClear={() => {
				setSearch("");
				setStatusFilter(null);
			}}
			onRetry={(name) => controller.refresh([name])}
			onPick={onPick}
			generation={snapshot.generation}
			typedSearch={typedSearch}
			onSearch={setSearch}
			onClose={toggleSessionList}
			closeLabel={closeLabel}
		/>
	);
	if (mode === "inline") {
		return (
			<aside
				aria-labelledby={headingId}
				data-session-list=""
				className="hidden w-72 flex-shrink-0 flex-col border-r border-border bg-card/40 xl:flex"
			>
				{skip}
				{panel}
			</aside>
		);
	}
	return (
		<ListDialog mode={mode}>
			{skip}
			{panel}
		</ListDialog>
	);
}

function ListDialog({ mode, children }: { mode: SessionListMode; children: React.ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	const setOpen = useSessionListStore((s) => s.setOpen);
	useDialogFocusTrap(ref, () => setOpen(false));
	return createPortal(
		<div
			className="fixed inset-0 z-40 bg-black/50"
			onClick={() => setOpen(false)}
			role="presentation"
		>
			<div
				ref={ref}
				// biome-ignore lint/a11y/useSemanticElements: a positioned panel in a portal; the focus trap and Escape come from useDialogFocusTrap.
				role="dialog"
				aria-modal="true"
				aria-label="Sessions"
				data-session-list=""
				onClick={(e) => e.stopPropagation()}
				className={
					mode === "sheet"
						? "absolute inset-x-0 bottom-0 flex max-h-[80dvh] flex-col rounded-t-xl border-t border-border bg-card"
						: "absolute inset-y-0 left-14 flex w-80 flex-col border-r border-border bg-card"
				}
			>
				{children}
			</div>
		</div>,
		document.body,
	);
}
