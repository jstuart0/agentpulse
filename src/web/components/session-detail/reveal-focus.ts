/**
 * AGEN-183: a button that shows more goes away when pressed, or leaves what it showed somewhere below.
 * Focus waits on the file's own button, then moves to the first new line or edit.
 */
export type Reveal = { line: number } | { edit: number };

/** The button of the file whose panel holds `root`. */
export function fileButton(root: HTMLElement): HTMLElement | null {
	return root.closest("li")?.querySelector<HTMLElement>("button[aria-controls]") ?? null;
}

/** False while what was asked for isn't drawn yet. */
export function revealFocus(root: HTMLElement, reveal: Reveal): boolean {
	const target =
		"line" in reveal
			? root.querySelectorAll<HTMLElement>("[data-diff-line]")[reveal.line]
			: root.querySelector<HTMLElement>(`[data-edit="${reveal.edit}"]`);
	if (!target) return false;
	const { activeElement, body } = root.ownerDocument;
	// Only from where the press left it.
	if (!activeElement || activeElement === body || activeElement === fileButton(root)) {
		target.setAttribute("tabindex", "-1");
		target.focus();
	}
	return true;
}
