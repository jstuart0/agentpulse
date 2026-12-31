import { Suspense, lazy } from "react";
import { useUiVariantStore } from "../stores/ui-variant-store.js";

const Index = lazy(() =>
	import("./current/SettingsIndex.js").then((m) => ({ default: m.SettingsIndex })),
);

/**
 * The Settings section index (M9) exists only in the Current layout and loads on demand. One of the few files that
 * read the layout (`ui-variant-guard.test.ts`).
 */
export function SettingsIndexSlot() {
	const current = useUiVariantStore((s) => s.variant === "current");
	if (!current) return null;
	return (
		<Suspense fallback={null}>
			<Index />
		</Suspense>
	);
}
