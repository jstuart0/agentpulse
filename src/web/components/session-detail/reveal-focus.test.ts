import { describe, expect, test } from "bun:test";
import { revealFocus } from "./reveal-focus.js";

function page(focused: "button" | "body" | "elsewhere" = "button") {
	const took: string[] = [];
	const element = (name: string) => ({
		setAttribute: (key: string, value: string) => took.push(`${name} ${key}=${value}`),
		focus: () => took.push(`${name} focused`),
	});
	const places = { button: element("button"), body: {}, elsewhere: {} };
	const lines = [element("line 0"), element("line 1")];
	const root = {
		ownerDocument: { activeElement: places[focused], body: places.body },
		closest: () => ({ querySelector: () => places.button }),
		querySelectorAll: () => lines,
		querySelector: (selector: string) =>
			selector === '[data-edit="7"]' ? element("edit 7") : null,
	} as unknown as HTMLElement;
	return { root, took };
}

describe("revealFocus", () => {
	test("focuses the named line or edit once it is there", () => {
		const line = page();
		expect(revealFocus(line.root, { line: 1 })).toBe(true);
		expect(line.took).toEqual(["line 1 tabindex=-1", "line 1 focused"]);
		const edit = page("body");
		expect(revealFocus(edit.root, { edit: 7 })).toBe(true);
		expect(edit.took).toContain("edit 7 focused");
	});

	test("waits for one that hasn't arrived", () => {
		const p = page();
		expect(revealFocus(p.root, { edit: 8 })).toBe(false);
		expect(p.took).toEqual([]);
	});

	test("never takes focus from somewhere the reader has gone since", () => {
		const p = page("elsewhere");
		expect(revealFocus(p.root, { edit: 7 })).toBe(true);
		expect(p.took).toEqual([]);
	});
});
