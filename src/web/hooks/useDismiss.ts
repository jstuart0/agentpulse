import { type RefObject, useEffect } from "react";

/**
 * Closes a popup on Escape or a press outside it (a confirmation dialog opened from it doesn't count as
 * outside). Escape also gives focus back to `trigger`, so a keyboard user isn't dropped onto the page body;
 * an outside press leaves focus where the person put it.
 */
export function useDismiss(
	open: boolean,
	container: RefObject<HTMLElement | null>,
	close: () => void,
	trigger?: RefObject<HTMLElement | null>,
) {
	useEffect(() => {
		if (!open) return;
		function onPointer(e: MouseEvent) {
			if ((e.target as Element).closest?.('[role="dialog"],[role="alertdialog"]')) return;
			if (!container.current?.contains(e.target as Node)) close();
		}
		function onKey(e: KeyboardEvent) {
			if (e.key !== "Escape") return;
			close();
			// A confirmation opened from the popup owns focus while it is up and puts it back itself.
			if (!document.querySelector('[role="dialog"],[role="alertdialog"]'))
				trigger?.current?.focus();
		}
		document.addEventListener("mousedown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	}, [open, container, close, trigger]);
}

/** Moves focus to the first enabled button in `panel` when it opens (a disclosure's contents are reached by Tab from there). */
export function useFocusFirstOnOpen(open: boolean, panel: RefObject<HTMLElement | null>) {
	useEffect(() => {
		if (!open) return;
		panel.current
			?.querySelector<HTMLElement>("button:not([disabled]),input:not([disabled])")
			?.focus();
	}, [open, panel]);
}
