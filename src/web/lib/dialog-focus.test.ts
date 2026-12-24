import { describe, expect, test } from "bun:test";
import {
	type FocusableInfo,
	initialFocusTarget,
	returnFocusTarget,
	tabAction,
	tabEnds,
	tabStops,
} from "./dialog-focus.js";

describe("initialFocusTarget", () => {
	test("something inside already took focus: leave it", () => {
		expect(initialFocusTarget({ panelHasFocus: true, hasHeading: true })).toBe("keep");
	});

	test("nothing inside took focus: the heading, so it is announced", () => {
		expect(initialFocusTarget({ panelHasFocus: false, hasHeading: true })).toBe("heading");
	});

	test("no heading either: the panel itself", () => {
		expect(initialFocusTarget({ panelHasFocus: false, hasHeading: false })).toBe("panel");
	});

	test("a control marked as the safe first stop wins over the heading", () => {
		expect(initialFocusTarget({ panelHasFocus: false, hasHeading: true, hasPreferred: true })).toBe(
			"preferred",
		);
	});

	test("but never takes focus from something that already has it", () => {
		expect(initialFocusTarget({ panelHasFocus: true, hasHeading: true, hasPreferred: true })).toBe(
			"keep",
		);
	});
});

describe("tabAction", () => {
	const base = {
		focusableCount: 3,
		activeInside: true,
		shift: false,
		onFirst: false,
		onLast: false,
	};

	test("with nothing to tab to, Tab is held (focus must not escape behind the dialog)", () => {
		expect(tabAction({ ...base, focusableCount: 0 })).toBe("block");
		expect(tabAction({ ...base, focusableCount: 0, shift: true })).toBe("block");
	});

	test("focus outside the dialog is pulled back to an end", () => {
		expect(tabAction({ ...base, activeInside: false })).toBe("first");
		expect(tabAction({ ...base, activeInside: false, shift: true })).toBe("last");
	});

	test("Tab on the last wraps to the first; Shift+Tab on the first wraps to the last", () => {
		expect(tabAction({ ...base, onLast: true })).toBe("first");
		expect(tabAction({ ...base, onFirst: true, shift: true })).toBe("last");
	});

	test("anywhere else the browser moves focus", () => {
		expect(tabAction(base)).toBe("native");
		expect(tabAction({ ...base, onFirst: true })).toBe("native");
		expect(tabAction({ ...base, onLast: true, shift: true })).toBe("native");
	});
});

describe("returnFocusTarget", () => {
	test("the opener, when it is still on the page and usable", () => {
		expect(
			returnFocusTarget({ hadOpener: true, openerConnected: true, openerDisabled: false }),
		).toBe("opener");
	});

	test("an opener that is gone, disabled or never existed falls back to the section heading", () => {
		expect(
			returnFocusTarget({ hadOpener: true, openerConnected: false, openerDisabled: false }),
		).toBe("fallback");
		expect(
			returnFocusTarget({ hadOpener: true, openerConnected: true, openerDisabled: true }),
		).toBe("fallback");
		expect(
			returnFocusTarget({ hadOpener: false, openerConnected: false, openerDisabled: false }),
		).toBe("fallback");
	});
});

describe("tab stops with radio groups", () => {
	const radio = (id: string, name: string, checked = false) => ({
		id,
		type: "radio",
		name,
		checked,
	});
	const button = (id: string) => ({ id, type: "button", name: null, checked: false });
	type Item = FocusableInfo & { id: string };
	const ids = (items: Item[]) => items.map((i) => i.id);

	test("a group counts once, on its checked member", () => {
		const items = [radio("a1", "a"), radio("a2", "a", true), radio("a3", "a"), button("b")];
		expect(ids(tabStops(items, "forward"))).toEqual(["a2", "b"]);
		expect(ids(tabStops(items, "backward"))).toEqual(["a2", "b"]);
	});

	test("a group with nothing checked is its first member going forward and its last going backward", () => {
		const items = [button("b"), radio("r1", "r"), radio("r2", "r"), radio("r3", "r")];
		expect(ids(tabStops(items, "forward"))).toEqual(["b", "r1"]);
		expect(ids(tabStops(items, "backward"))).toEqual(["b", "r3"]);
	});

	test("Shift+Tab from a checked middle radio of the first group wraps to the last stop", () => {
		const items = [
			radio("a1", "a"),
			radio("a2", "a", true),
			radio("a3", "a"),
			button("b"),
			button("c"),
		];
		const ends = tabEnds(items, items[1] as Item);
		expect(ends.onFirst).toBe(true);
		expect(
			tabAction({
				focusableCount: 5,
				activeInside: true,
				shift: true,
				onFirst: ends.onFirst,
				onLast: ends.onLast,
			}),
		).toBe("last");
		expect(ends.last?.id).toBe("c");
	});

	test("Tab from a checked radio of a group that is the last stop wraps to the first", () => {
		const items = [button("x"), radio("g1", "g"), radio("g2", "g", true), radio("g3", "g")];
		const ends = tabEnds(items, items[2] as Item);
		expect(ends.onLast).toBe(true);
		expect(
			tabAction({
				focusableCount: 4,
				activeInside: true,
				shift: false,
				onFirst: ends.onFirst,
				onLast: ends.onLast,
			}),
		).toBe("first");
		expect(ends.first?.id).toBe("x");
	});

	test("wrapping backward from the first stop reaches the last radio of a group with nothing checked", () => {
		const items = [button("first"), radio("r1", "r"), radio("r2", "r"), radio("r3", "r")];
		const ends = tabEnds(items, items[0] as Item);
		expect(ends.onFirst).toBe(true);
		expect(ends.last?.id).toBe("r3");
	});

	test("a list with no radios has the same ends as before", () => {
		const items = [button("cancel"), button("confirm")];
		const ends = tabEnds(items, items[1] as Item);
		expect([ends.first?.id, ends.last?.id]).toEqual(["cancel", "confirm"]);
		expect([ends.onFirst, ends.onLast]).toEqual([false, true]);
		expect(tabEnds([], null)).toEqual({ first: null, last: null, onFirst: false, onLast: false });
	});

	test("nameless radios are each their own stop", () => {
		const items = [
			{ id: "n1", type: "radio", name: "", checked: false },
			{ id: "n2", type: "radio", name: "", checked: false },
		];
		expect(ids(tabStops(items, "forward"))).toEqual(["n1", "n2"]);
	});
});
