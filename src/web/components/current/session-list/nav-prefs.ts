import { browserStorage } from "../../../lib/id-set-storage.js";
import { LAYOUT_NAV_KEY_PREFIX } from "../../../lib/ui-variant.js";

/** Per-viewer Current-layout navigation preferences. Their keys are rollout keys: they don't mark a browser as "already in use". */
const viewerPart = (viewerId: string | null) => viewerId ?? "anon";

export const listCollapsedKey = (viewerId: string | null) =>
	`${LAYOUT_NAV_KEY_PREFIX}list.${viewerPart(viewerId)}`;
export const pinnedRowKey = (viewerId: string | null) =>
	`${LAYOUT_NAV_KEY_PREFIX}pinned.${viewerPart(viewerId)}`;

export const sessionListModeKey = (viewerId: string | null) =>
	`${LAYOUT_NAV_KEY_PREFIX}sessionListMode.${viewerPart(viewerId)}`;
export const sessionTreeExpandedKey = (viewerId: string | null) =>
	`${LAYOUT_NAV_KEY_PREFIX}sessionTreeExpanded.${viewerPart(viewerId)}`;

/** Reads one stored string; never throws. */
export function readText(key: string): string | null {
	try {
		return browserStorage()?.getItem(key) ?? null;
	} catch {
		return null;
	}
}

/** Writes one string; a refused write leaves the choice in effect for this page only. */
export function writeText(key: string, value: string): void {
	try {
		browserStorage()?.setItem(key, value);
	} catch {
		// storage unavailable
	}
}

export function readFlag(key: string): boolean | null {
	try {
		const raw = browserStorage()?.getItem(key) ?? null;
		return raw === "1" ? true : raw === "0" ? false : null;
	} catch {
		return null;
	}
}

export function writeFlag(key: string, value: boolean): void {
	try {
		browserStorage()?.setItem(key, value ? "1" : "0");
	} catch {
		// storage unavailable: the choice holds for this page only
	}
}
