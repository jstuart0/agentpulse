import { useEffect } from "react";
import { useUserStore } from "../stores/user-store.js";

/**
 * Starts the layout's boot work (resolve, report, follow other tabs) once the app is showing and the viewer is
 * known, after first render. The work is a separate chunk: the entry carries only this and the load snapshot.
 * The only thing App.tsx knows about the layout.
 */
export function useLayoutReporting(appReady: boolean): void {
	const loaded = useUserStore((s) => s.loaded);
	const userId = useUserStore((s) => s.userId ?? null);

	useEffect(() => {
		if (!appReady || !loaded) return;
		let stop: (() => void) | undefined;
		let cancelled = false;
		void import("../lib/layoutBoot.js")
			.then((boot) => {
				if (!cancelled) stop = boot.startLayoutBoot(userId);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			stop?.();
		};
	}, [appReady, loaded, userId]);
}
