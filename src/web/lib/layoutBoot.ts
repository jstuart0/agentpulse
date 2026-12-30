/**
 * What happens once the app is showing and the viewer is known: resolve their layout (writing the cohort marker
 * once), report it, and follow another tab's switch. Loaded on demand by `useLayoutReporting`, so the entry chunk
 * carries only the page-load snapshot and the hook that asks for this.
 */
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { reportLayoutOnLoad } from "./layout-report.js";
import { variantKey } from "./ui-variant.js";

/** Returns what to undo when the viewer changes or the app unmounts. */
export function startLayoutBoot(userId: string | null): () => void {
	const store = useUiVariantStore.getState();
	store.adopt(userId);
	const { viewer, variant } = useUiVariantStore.getState();
	if (viewer === null) return () => {};
	reportLayoutOnLoad(globalThis.localStorage ?? null, viewer, variant);

	const key = variantKey(viewer);
	const onStorage = (event: StorageEvent) => {
		if (event.key === key || event.key === null) useUiVariantStore.getState().refresh();
	};
	window.addEventListener("storage", onStorage);
	return () => window.removeEventListener("storage", onStorage);
}
