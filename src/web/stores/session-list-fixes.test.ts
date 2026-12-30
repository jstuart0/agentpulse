import { beforeEach, describe, expect, test } from "bun:test";
import {
	__resetForgottenForTests,
	handleGoneSession,
	noteOpenedFromList,
} from "./forget-gone-sessions.js";
import { listRailsSidebar } from "./session-list-store.js";

describe("the sidebar folds to its rail for the list (M-1)", () => {
	test("inline and showing, or an open overlay; not a sheet, a closed overlay or a folded inline list", () => {
		expect(listRailsSidebar({ mode: "inline", open: false, inlineCollapsed: false })).toBe(true);
		expect(listRailsSidebar({ mode: "inline", open: false, inlineCollapsed: true })).toBe(false);
		expect(listRailsSidebar({ mode: "overlay", open: true, inlineCollapsed: false })).toBe(true);
		expect(listRailsSidebar({ mode: "overlay", open: false, inlineCollapsed: false })).toBe(false);
		expect(listRailsSidebar({ mode: "sheet", open: true, inlineCollapsed: false })).toBe(false);
	});
});

describe("a session opened from the list that turns out to be gone", () => {
	beforeEach(() => __resetForgottenForTests());
	test("is a confirmed deletion ('Session deleted'); one never opened from it is not", () => {
		expect(handleGoneSession("x", false).notice).toBe(false);
		noteOpenedFromList("y");
		expect(handleGoneSession("y", false).notice).toBe(true);
	});
});
