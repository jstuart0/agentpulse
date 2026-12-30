import { create } from "zustand";

/** How the session list beside session pages is shown: a sheet below md, an overlay at md to xl, inline from xl. */
export type SessionListMode = "sheet" | "overlay" | "inline";

interface SessionListStore {
	mode: SessionListMode;
	/** Open as a sheet or an overlay (never remembered). */
	open: boolean;
	/** The inline list is folded away (remembered per viewer). */
	inlineCollapsed: boolean;
	setMode: (mode: SessionListMode) => void;
	setOpen: (open: boolean) => void;
	setInlineCollapsed: (collapsed: boolean) => void;
}

/** From the viewport: inline from 1280px (xl), an overlay from 768px (md), else a sheet. */
export function modeForWidth(width: number): SessionListMode {
	return width >= 1280 ? "inline" : width >= 768 ? "overlay" : "sheet";
}

export const useSessionListStore = create<SessionListStore>((set) => ({
	mode: typeof window === "undefined" ? "overlay" : modeForWidth(window.innerWidth),
	open: false,
	inlineCollapsed: false,
	setMode: (mode) => set({ mode }),
	setOpen: (open) => set({ open }),
	setInlineCollapsed: (inlineCollapsed) => set({ inlineCollapsed }),
}));

/** Whether the list is on screen now. */
export function listVisible(s: Pick<SessionListStore, "mode" | "open" | "inlineCollapsed">) {
	return s.mode === "inline" ? !s.inlineCollapsed : s.open;
}

/** Showing inline, or open as an overlay (which sits against the rail): the app sidebar folds to its icon rail. */
export function listRailsSidebar(s: Pick<SessionListStore, "mode" | "open" | "inlineCollapsed">) {
	return s.mode === "inline" ? !s.inlineCollapsed : s.mode === "overlay" && s.open;
}
