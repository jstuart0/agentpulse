import { create } from "zustand";
import {
	readText,
	sessionListModeKey,
	sessionTreeExpandedKey,
	writeText,
} from "../session-list/nav-prefs.js";

/** How the session list is arranged: grouped by state (the Phase 4 list) or as a tree of projects. */
export type SessionListArrangement = "status" | "tree";

export const DEFAULT_ARRANGEMENT: SessionListArrangement = "status";

/** Most project nodes remembered as open; the oldest opened fall off first. */
export const MAX_EXPANDED = 50;

export function parseArrangement(raw: string | null): SessionListArrangement {
	return raw === "tree" ? "tree" : DEFAULT_ARRANGEMENT;
}

/** A stored list of ids: anything that isn't an array of strings reads as none; capped to the newest `MAX_EXPANDED`. */
export function parseExpanded(raw: string | null): string[] {
	if (raw === null) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const ids = parsed.filter((v): v is string => typeof v === "string" && v !== "");
		return capExpanded([...new Set(ids)]);
	} catch {
		return [];
	}
}

/** Keeps the newest `MAX_EXPANDED` of an oldest-first list. */
export function capExpanded(ids: readonly string[]): string[] {
	return ids.length > MAX_EXPANDED ? ids.slice(ids.length - MAX_EXPANDED) : [...ids];
}

interface ListModeStore {
	viewer: string | null | undefined;
	arrangement: SessionListArrangement;
	/** Reads this viewer's choice; a no-op for the viewer already loaded. */
	load: (viewer: string | null) => void;
	choose: (arrangement: SessionListArrangement) => void;
}

/** The viewer's choice of arrangement, remembered per viewer. Small and shared by the Settings control and the list. */
export const useListModeStore = create<ListModeStore>((set, get) => ({
	viewer: undefined,
	arrangement: DEFAULT_ARRANGEMENT,
	load: (viewer) => {
		if (get().viewer === viewer) return;
		set({ viewer, arrangement: parseArrangement(readText(sessionListModeKey(viewer))) });
	},
	choose: (arrangement) => {
		const { viewer } = get();
		if (viewer !== undefined) writeText(sessionListModeKey(viewer), arrangement);
		set({ arrangement });
	},
}));

export function readExpanded(viewer: string | null): string[] {
	return parseExpanded(readText(sessionTreeExpandedKey(viewer)));
}

export function writeExpanded(viewer: string | null, ids: readonly string[]): void {
	writeText(sessionTreeExpandedKey(viewer), JSON.stringify(capExpanded(ids)));
}
