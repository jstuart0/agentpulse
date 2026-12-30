import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type CardMenuItemId, cardMenuItems, focusAfterChoice } from "./card-menu.js";

const all = { canRename: true, canPin: true, canArchive: true, canDelete: true };
const none = { canRename: false, canPin: false, canArchive: false, canDelete: false };
const ids = (items: ReturnType<typeof cardMenuItems>) => items.map((i) => i.id);

describe("cardMenuItems", () => {
	const cases: Array<{
		name: string;
		access: typeof all;
		session: { isPinned: boolean; isArchived: boolean };
		manageable: boolean;
		expected: CardMenuItemId[];
	}> = [
		{
			name: "active session, owner: rename and pin only",
			access: all,
			session: { isPinned: false, isArchived: false },
			manageable: false,
			expected: ["rename", "pin"],
		},
		{
			name: "finished session, owner: everything",
			access: all,
			session: { isPinned: false, isArchived: false },
			manageable: true,
			expected: ["rename", "pin", "archive", "delete"],
		},
		{
			name: "archived: no second archive",
			access: all,
			session: { isPinned: false, isArchived: true },
			manageable: true,
			expected: ["rename", "pin", "delete"],
		},
		{
			name: "someone else's session in team mode: nothing, so no menu",
			access: none,
			session: { isPinned: false, isArchived: false },
			manageable: true,
			expected: [],
		},
	];
	for (const c of cases) {
		test(c.name, () =>
			expect(ids(cardMenuItems(c.access, c.session, c.manageable))).toEqual(c.expected));
	}

	test("pin reads Unpin on a pinned session, and only Delete is marked dangerous", () => {
		const items = cardMenuItems(all, { isPinned: true, isArchived: false }, true);
		expect(items.find((i) => i.id === "pin")?.label).toBe("Unpin");
		expect(items.filter((i) => i.danger).map((i) => i.id)).toEqual(["delete"]);
	});
});

describe("focusAfterChoice", () => {
	test("Pin and Archive return focus to the menu button; Rename and Delete keep the focus their own control takes", () => {
		expect(focusAfterChoice("pin")).toBe("menu_button");
		expect(focusAfterChoice("archive")).toBe("menu_button");
		expect(focusAfterChoice("rename")).toBe("action_owns_focus");
		expect(focusAfterChoice("delete")).toBe("action_owns_focus");
	});

	test("the opened panel applies it after choosing", () => {
		const src = readFileSync(
			join(import.meta.dir, "..", "components", "CardMenuPanel.tsx"),
			"utf8",
		);
		expect(src).toContain("focusAfterChoice(item.id)");
		expect(src).toContain("returnFocusTo.current?.focus()");
	});
});
