/**
 * What happens once the app is showing and the viewer is known: resolve their layout (writing the cohort marker
 * once), report it, and follow another tab's switch. Loaded on demand by `useLayoutReporting`, so the entry chunk
 * carries only the page-load snapshot and the hook that asks for this.
 */
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { reportLayoutOnLoad, storedSessionList } from "./layout-report.js";
import { readIntroSeen, shouldShowLayoutIntro } from "./layoutIntro.js";
import { DEFAULT_UI_VARIANT, guardedLocalStorage, variantKey } from "./ui-variant.js";

/** Returns what to undo when the viewer changes or the app unmounts. */
export function startLayoutBoot(userId: string | null): () => void {
	const store = useUiVariantStore.getState();
	store.adopt(userId);
	const { viewer, variant, chosen, cohort } = useUiVariantStore.getState();
	if (viewer === null) return () => {};
	const storage = guardedLocalStorage();
	reportLayoutOnLoad(
		storage,
		viewer,
		variant,
		Date.now(),
		variant === "current" ? storedSessionList(storage, userId) : undefined,
	);
	useUiVariantStore.setState({
		introPending: shouldShowLayoutIntro({
			chosen,
			cohort,
			seen: readIntroSeen(storage, viewer),
			defaultVariant: DEFAULT_UI_VARIANT,
		}),
	});

	const key = variantKey(viewer);
	const onStorage = (event: StorageEvent) => {
		if (event.key === key || event.key === null) useUiVariantStore.getState().refresh();
	};
	window.addEventListener("storage", onStorage);
	return () => window.removeEventListener("storage", onStorage);
}
