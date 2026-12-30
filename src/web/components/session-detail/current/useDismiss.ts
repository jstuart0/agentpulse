import { type RefObject, useEffect } from "react";

/** Closes a popup on Escape or a press outside it (a confirmation dialog opened from it doesn't count as outside). */
export function useDismiss(
	open: boolean,
	container: RefObject<HTMLElement | null>,
	close: () => void,
) {
	useEffect(() => {
		if (!open) return;
		function onPointer(e: MouseEvent) {
			if ((e.target as Element).closest?.('[role="dialog"],[role="alertdialog"]')) return;
			if (!container.current?.contains(e.target as Node)) close();
		}
		function onKey(e: KeyboardEvent) {
			if (e.key === "Escape") close();
		}
		document.addEventListener("mousedown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	}, [open, container, close]);
}
