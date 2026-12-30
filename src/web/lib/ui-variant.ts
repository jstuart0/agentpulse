/**
 * Which layout the viewer sees (UI usability campaign, AGEN-188): Classic (the layout every install has had) or
 * Current (the redesign). Pure: no React, no zustand, no `window`; storage is passed in so every case is testable.
 *
 * Per viewer, in localStorage, so two people on one browser choose separately:
 *   agentpulse.uiVariant.<viewer>      "classic" | "current"   the viewer's own choice
 *   agentpulse.layoutCohort.<viewer>   "existing" | "fresh"    was this browser already in use before the switch
 *                                                              shipped; written once, only when absent
 *   agentpulse.layoutIntroSeen.<viewer>, agentpulse.layoutReportedAt.<viewer>   later phases and the reporter
 * `<viewer>` is `anon` with auth off, else the encoded user id.
 *
 * Only the files in `ui-variant-guard.test.ts`'s allowlist may import this module: the layout is read in one place.
 */
export type UiVariant = "classic" | "current";
export type LayoutCohort = "existing" | "fresh";

/**
 * The layout a viewer sees when they haven't chosen one. Flipped to Current in the release that holds the session
 * page and dashboard phases (AGEN-188 phase 3). A stored choice always wins, so a viewer who picked Classic keeps it.
 */
export const DEFAULT_UI_VARIANT: UiVariant = "current";

export const VARIANT_KEY_PREFIX = "agentpulse.uiVariant.";
/**
 * Viewer-independent hint of the layout last in effect, read synchronously at startup so a viewer who stored
 * Classic doesn't see Current for the moments before their id is known. `adopt` then corrects it. It sits under the
 * `uiVariant.` prefix, so it is a rollout key and never makes a browser "existing".
 */
export const LAST_VARIANT_HINT_KEY = `${VARIANT_KEY_PREFIX}last`;
export const COHORT_KEY_PREFIX = "agentpulse.layoutCohort.";
export const INTRO_SEEN_KEY_PREFIX = "agentpulse.layoutIntroSeen.";
export const REPORTED_AT_KEY_PREFIX = "agentpulse.layoutReportedAt.";

/** Current-layout navigation preferences (the session list folded, the pinned row): per viewer, part of the rollout. */
export const LAYOUT_NAV_KEY_PREFIX = "agentpulse.layoutNav.";

/** Where the Current layout's session-list arrangement ("status" or "tree") is kept; the one key the reporter also reads. */
export const sessionListModeKey = (userId: string | null) =>
	`${LAYOUT_NAV_KEY_PREFIX}sessionListMode.${userId ?? "anon"}`;

/** The rollout's own keys: they never count as "this browser was already in use". */
const ROLLOUT_PREFIXES = [
	VARIANT_KEY_PREFIX,
	COHORT_KEY_PREFIX,
	INTRO_SEEN_KEY_PREFIX,
	REPORTED_AT_KEY_PREFIX,
	LAYOUT_NAV_KEY_PREFIX,
];
/** The theme key is `agentpulse-theme` (a hyphen): every first load writes it, so it never matches `agentpulse.`. */
export function isRolloutKey(key: string): boolean {
	return ROLLOUT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** True for a key a browser in use before the switch shipped would hold: `agentpulse.*` that is not the rollout's own. */
export function isPreexistingPreferenceKey(key: string): boolean {
	return key.startsWith("agentpulse.") && !isRolloutKey(key);
}

/** The slice of Storage this module needs. */
export interface KeyValueStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

/** The browser's storage, or null when it is blocked: some browsers throw from the `localStorage` getter itself. */
export function guardedLocalStorage(): KeyValueStorage | null {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

/** `anon` for no signed-in viewer, else the encoded id (the dot too, so no viewer's keys can match another's). */
export function viewerKey(userId: string | null): string {
	return userId === null ? "anon" : encodeURIComponent(userId).replaceAll(".", "%2E");
}

export const variantKey = (viewer: string) => `${VARIANT_KEY_PREFIX}${viewer}`;
export const cohortKey = (viewer: string) => `${COHORT_KEY_PREFIX}${viewer}`;
export const reportedAtKey = (viewer: string) => `${REPORTED_AT_KEY_PREFIX}${viewer}`;

export function parseVariant(raw: string | null): UiVariant | null {
	return raw === "classic" || raw === "current" ? raw : null;
}

function safeGet(storage: KeyValueStorage | null, key: string): string | null {
	if (!storage) return null;
	try {
		return storage.getItem(key);
	} catch {
		return null;
	}
}

/** The viewer's stored choice; a corrupt value reads as no choice. */
export function readStoredVariant(
	storage: KeyValueStorage | null,
	viewer: string,
): UiVariant | null {
	return parseVariant(safeGet(storage, variantKey(viewer)));
}

/** Stores the choice; false when storage refused (private mode, quota). */
export function writeStoredVariant(
	storage: KeyValueStorage | null,
	viewer: string,
	variant: UiVariant,
): boolean {
	if (!storage) return false;
	try {
		storage.setItem(variantKey(viewer), variant);
		return true;
	} catch {
		return false;
	}
}

/** The marker as stored: "absent" is not "corrupt", because only an absent marker is written. */
export function readCohortMarker(
	storage: KeyValueStorage | null,
	viewer: string,
): LayoutCohort | "absent" | "corrupt" {
	const raw = safeGet(storage, cohortKey(viewer));
	if (raw === null) return "absent";
	return raw === "existing" || raw === "fresh" ? raw : "corrupt";
}

/** The cohort the resolver uses: a corrupt, absent or unreadable marker reads as fresh. */
export function readCohort(storage: KeyValueStorage | null, viewer: string): LayoutCohort {
	const marker = readCohortMarker(storage, viewer);
	return marker === "existing" ? "existing" : "fresh";
}

/**
 * Writes the marker once, only when absent, from what the page-load snapshot saw: a browser holding any
 * pre-existing preference before this page loaded is `existing`, anything else `fresh`. A corrupt marker is left
 * alone (it reads as fresh); unavailable storage writes nothing. Returns the cohort now in effect.
 */
export function ensureCohortMarker(
	storage: KeyValueStorage | null,
	viewer: string,
	hadPreexistingPreferences: boolean,
): LayoutCohort {
	if (readCohortMarker(storage, viewer) !== "absent" || !storage)
		return readCohort(storage, viewer);
	const cohort: LayoutCohort = hadPreexistingPreferences ? "existing" : "fresh";
	try {
		storage.setItem(cohortKey(viewer), cohort);
	} catch {
		return "fresh";
	}
	return cohort;
}

export interface ResolvedVariant {
	variant: UiVariant;
	/** True when the viewer picked it (a stored value), false when it is the default. */
	chosen: boolean;
	cohort: LayoutCohort;
}

/** The layout in effect: the viewer's stored choice, else the default. The cohort never changes the layout, only whether the intro strip shows (`layoutIntro.ts`). */
export function resolveUiVariant(input: {
	stored: UiVariant | null;
	cohort: LayoutCohort;
	defaultVariant?: UiVariant;
}): ResolvedVariant {
	if (input.stored) return { variant: input.stored, chosen: true, cohort: input.cohort };
	return {
		variant: input.defaultVariant ?? DEFAULT_UI_VARIANT,
		chosen: false,
		cohort: input.cohort,
	};
}
