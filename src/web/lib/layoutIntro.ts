/**
 * The one-time strip that tells people already using AgentPulse the default layout changed (UI usability campaign,
 * phase 3). Pure: storage is passed in. Lives apart from `ui-variant.ts` so the entry chunk doesn't carry it; it is
 * loaded with the boot work and the strip itself.
 *
 * Shown only when all hold: the viewer never chose a layout (the default changed under them), their cohort marker
 * says `existing` (this browser was in use before the switch shipped; a missing, `fresh` or corrupt marker is fresh),
 * the default is not what they had before (it is Current), and they haven't dismissed it
 * (`agentpulse.layoutIntroSeen.<viewer>`).
 */
import {
	INTRO_SEEN_KEY_PREFIX,
	type KeyValueStorage,
	type LayoutCohort,
	type UiVariant,
} from "./ui-variant.js";

export const introSeenKey = (viewer: string) => `${INTRO_SEEN_KEY_PREFIX}${viewer}`;

export function readIntroSeen(storage: KeyValueStorage | null, viewer: string): boolean {
	try {
		return storage?.getItem(introSeenKey(viewer)) === "1";
	} catch {
		return false;
	}
}

/** Remembers the dismissal; false when storage refused (the strip then comes back on the next load). */
export function writeIntroSeen(storage: KeyValueStorage | null, viewer: string): boolean {
	if (!storage) return false;
	try {
		storage.setItem(introSeenKey(viewer), "1");
		return true;
	} catch {
		return false;
	}
}

export function shouldShowLayoutIntro(input: {
	chosen: boolean;
	cohort: LayoutCohort;
	seen: boolean;
	defaultVariant: UiVariant;
}): boolean {
	return (
		!input.chosen &&
		input.cohort === "existing" &&
		!input.seen &&
		input.defaultVariant === "current"
	);
}
