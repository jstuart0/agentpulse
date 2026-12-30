/**
 * The layout in effect for the signed-in viewer (UI usability campaign). Adopts the viewer when who is looking
 * becomes known, writes the cohort marker once, and holds the resolved variant. Choosing stores it per viewer.
 * Only the files in `ui-variant-guard.test.ts`'s allowlist import this.
 */
import { create } from "zustand";
import { hadPreexistingPreferences } from "../lib/storage-snapshot.js";
import {
	DEFAULT_UI_VARIANT,
	type KeyValueStorage,
	LAST_VARIANT_HINT_KEY,
	type LayoutCohort,
	type UiVariant,
	ensureCohortMarker,
	parseVariant,
	readCohort,
	readStoredVariant,
	resolveUiVariant,
	viewerKey,
	writeStoredVariant,
} from "../lib/ui-variant.js";

function storage(): KeyValueStorage | null {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

function readVariantHint(storage: KeyValueStorage | null): UiVariant | null {
	try {
		return parseVariant(storage?.getItem(LAST_VARIANT_HINT_KEY) ?? null);
	} catch {
		return null;
	}
}

/** Best effort: the hint is only a head start for the next load. */
function writeVariantHint(storage: KeyValueStorage | null, variant: UiVariant): void {
	if (!storage) return;
	try {
		storage.setItem(LAST_VARIANT_HINT_KEY, variant);
	} catch {
		// ignored
	}
}

interface UiVariantState {
	/** The viewer key the state was resolved for; null before the viewer is known. */
	viewer: string | null;
	variant: UiVariant;
	chosen: boolean;
	cohort: LayoutCohort;
	/** True while the one-time "the default layout changed" strip is due; decided by the boot work, cleared by choosing or dismissing. */
	introPending: boolean;
	/** Resolves for a viewer (and writes the cohort marker, once, when absent). */
	adopt: (userId: string | null) => void;
	/** Stores the viewer's choice; false when storage refused (the choice then lasts until reload). */
	choose: (variant: UiVariant) => boolean;
	/** Re-reads storage (another tab changed it). */
	refresh: () => void;
}

export const useUiVariantStore = create<UiVariantState>((set, get) => ({
	viewer: null,
	// The last layout in effect on this browser, until `adopt` knows whose choice applies.
	variant: readVariantHint(storage()) ?? DEFAULT_UI_VARIANT,
	chosen: false,
	cohort: "fresh",
	introPending: false,
	adopt: (userId) => {
		const viewer = viewerKey(userId);
		const store = storage();
		const cohort = ensureCohortMarker(store, viewer, hadPreexistingPreferences === true);
		const resolved = resolveUiVariant({ stored: readStoredVariant(store, viewer), cohort });
		writeVariantHint(store, resolved.variant);
		set({ viewer, ...resolved });
	},
	choose: (variant) => {
		const { viewer, cohort } = get();
		if (viewer === null) return false;
		const stored = writeStoredVariant(storage(), viewer, variant);
		writeVariantHint(storage(), variant);
		set({ variant, chosen: true, cohort, introPending: false });
		return stored;
	},
	refresh: () => {
		const { viewer } = get();
		if (viewer === null) return;
		const store = storage();
		const resolved = resolveUiVariant({
			stored: readStoredVariant(store, viewer),
			cohort: readCohort(store, viewer),
		});
		writeVariantHint(store, resolved.variant);
		set(resolved);
	},
}));

/** Test only. */
export function resetUiVariantStoreForTests(): void {
	useUiVariantStore.setState({
		viewer: null,
		variant: readVariantHint(storage()) ?? DEFAULT_UI_VARIANT,
		chosen: false,
		cohort: "fresh",
		introPending: false,
	});
}
