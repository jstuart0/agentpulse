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

/** Opens or folds the list in the way its size calls for: inline folds (and is remembered), the others open and close. */
export function toggleSessionList(): void {
	const s = useSessionListStore.getState();
	if (s.mode === "inline") s.setInlineCollapsed(!s.inlineCollapsed);
	else s.setOpen(!s.open);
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

	return (
		<div className="flex flex-shrink-0 items-center gap-3 border-b border-border/60 px-3 md:px-4">
			<button
				type="button"
				onClick={toggleSessionList}
				aria-expanded={visible}
				aria-keyshortcuts="["
				title="Sessions ( [ )"
				data-session-list-trigger=""
				className="min-h-11 text-sm font-medium text-foreground hover:text-primary md:min-h-9"
			>
				Sessions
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
	const panel = tree ? (
		<Suspense fallback={null}>
			<SessionTreePanel headingId={headingId} onPick={onPick} />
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
		/>
	);
	if (mode === "inline") {
		return (
			<aside
				aria-labelledby={headingId}
				className="hidden w-72 flex-shrink-0 flex-col border-r border-border bg-card/40 xl:flex"
			>
				{panel}
			</aside>
		);
	}
	return <ListDialog mode={mode}>{panel}</ListDialog>;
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
