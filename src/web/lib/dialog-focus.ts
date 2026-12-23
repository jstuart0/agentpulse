/**
 * The focus decisions a modal dialog makes, as pure functions so each branch
 * is tested; useDialogFocusTrap only gathers the facts and acts on the answer.
 */

/** Where focus goes when a dialog opens. */
export type InitialFocus = "keep" | "preferred" | "heading" | "panel";

export function initialFocusTarget(input: {
	panelHasFocus: boolean;
	hasHeading: boolean;
	/** A control inside is marked as where focus should start (the safe button of a confirmation). */
	hasPreferred?: boolean;
}): InitialFocus {
	if (input.panelHasFocus) return "keep";
	if (input.hasPreferred) return "preferred";
	return input.hasHeading ? "heading" : "panel";
}

export type TabAction = "native" | "first" | "last" | "block";

/** What Tab or Shift+Tab does inside the dialog. */
export function tabAction(input: {
	focusableCount: number;
	activeInside: boolean;
	shift: boolean;
	onFirst: boolean;
	onLast: boolean;
}): TabAction {
	if (input.focusableCount === 0) return "block";
	if (!input.activeInside) return input.shift ? "last" : "first";
	if (input.shift && input.onFirst) return "last";
	if (!input.shift && input.onLast) return "first";
	return "native";
}

/** What the trap needs to know about a focusable element to count tab stops. */
export interface FocusableInfo {
	type?: string | null;
	name?: string | null;
	checked?: boolean;
}

function radioGroupOf(item: FocusableInfo): string | null {
	return item.type === "radio" && item.name ? item.name : null;
}

/**
 * The tab stops among these focusables, in document order. A browser tabs into a radio group once, onto its
 * checked member; with none checked it lands on the first member going forward and the last going backward.
 * Each group is collapsed to that one member, standing where the group's first member stood.
 */
export function tabStops<T extends FocusableInfo>(
	items: readonly T[],
	direction: "forward" | "backward",
): T[] {
	const members = new Map<string, T[]>();
	for (const item of items) {
		const group = radioGroupOf(item);
		if (group) members.set(group, [...(members.get(group) ?? []), item]);
	}
	const stops: T[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const group = radioGroupOf(item);
		if (!group) {
			stops.push(item);
			continue;
		}
		if (seen.has(group)) continue;
		seen.add(group);
		const all = members.get(group) as T[];
		const stop =
			all.find((member) => member.checked) ??
			(direction === "forward" ? all[0] : all[all.length - 1]);
		if (stop) stops.push(stop);
	}
	return stops;
}

/**
 * The ends of the tab order, for wrapping. `first` is where Tab goes from the last stop; `last` is where
 * Shift+Tab goes from the first. `onFirst`/`onLast` hold for the stop itself and for any member of its radio
 * group, since leaving a group in either direction leaves the dialog's end.
 */
export function tabEnds<T extends FocusableInfo>(
	items: readonly T[],
	active: T | null,
): { first: T | null; last: T | null; onFirst: boolean; onLast: boolean } {
	const forward = tabStops(items, "forward");
	const backward = tabStops(items, "backward");
	const first = forward[0] ?? null;
	const last = backward[backward.length - 1] ?? null;
	const sameStop = (a: T | null, b: T | null) => {
		if (!a || !b) return false;
		if (a === b) return true;
		const group = radioGroupOf(a);
		return group !== null && group === radioGroupOf(b);
	};
	return { first, last, onFirst: sameStop(active, first), onLast: sameStop(active, last) };
}

export type ReturnFocus = "opener" | "fallback";

/** Where focus goes when the dialog closes: back to what opened it, else the section's heading. */
export function returnFocusTarget(input: {
	hadOpener: boolean;
	openerConnected: boolean;
	openerDisabled: boolean;
}): ReturnFocus {
	return input.hadOpener && input.openerConnected && !input.openerDisabled ? "opener" : "fallback";
}
