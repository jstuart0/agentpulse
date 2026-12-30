import { describe, expect, test } from "bun:test";
import {
	changedFilterCount,
	hiddenToolRowCount,
	hiddenToolRowsText,
	moreViewsLabel,
} from "./activity-toolbar-view.js";
import { splitTabs, tabCapacity } from "./tab-layout.js";

const entry = (id: string) => ({ id, label: id, badge: null, ariaLabel: undefined }) as never;
const ALL = [
	"overview",
	"summary",
	"activity",
	"changes",
	"notes",
	"instructions",
	"launch",
	"ai",
].map(entry);

describe("tab capacity and split (H1)", () => {
	test("phones 4, tablets 6, wide 8", () => {
		expect([tabCapacity(375), tabCapacity(800), tabCapacity(1440)]).toEqual([4, 6, 8]);
	});
	test("all 8 fit on a wide screen", () => {
		const { visible, overflow } = splitTabs(ALL, 8, "activity");
		expect(visible).toHaveLength(8);
		expect(overflow).toHaveLength(0);
	});
	test("a narrow bar keeps Activity, Overview, Changes, Summary and puts the rest under More", () => {
		const { visible, overflow } = splitTabs(ALL, 4, "activity");
		expect(visible.map((t) => t.id).sort()).toEqual(["activity", "changes", "overview", "summary"]);
		expect(overflow.map((t) => t.id)).toEqual(["notes", "instructions", "launch", "ai"]);
	});
	test("the tab showing is never under More", () => {
		const { visible, overflow } = splitTabs(ALL, 4, "ai");
		expect(visible.map((t) => t.id)).toContain("ai");
		expect(overflow.map((t) => t.id)).not.toContain("ai");
		expect(visible).toHaveLength(4);
	});
});

describe("activity toolbar view state", () => {
	const events = [
		{ id: 1, category: "user_prompt", content: "hi", eventType: "UserPromptSubmit" },
		{ id: 2, category: "tool_event", content: "ran", eventType: "PostToolUse" },
		{ id: 3, category: "tool_event", content: "ran", eventType: "PostToolUse" },
	] as never[];
	test("the filter count is how many differ from the defaults", () => {
		expect(changedFilterCount({ showSystem: true, showTools: false, showNoisyTools: false })).toBe(
			0,
		);
		expect(changedFilterCount({ showSystem: false, showTools: true, showNoisyTools: false })).toBe(
			2,
		);
	});
	test("hidden tool rows are what turning Tools on would add; none when already on or implied", () => {
		const off = { showSystem: true, showTools: false, showNoisyTools: false };
		expect(hiddenToolRowCount(events, "progress", off)).toBe(2);
		expect(hiddenToolRowCount(events, "progress", { ...off, showTools: true })).toBe(0);
		expect(hiddenToolRowCount(events, "debug", off)).toBe(0);
		expect(hiddenToolRowsText(1)).toBe("1 tool row hidden");
		expect(hiddenToolRowsText(2)).toBe("2 tool rows hidden");
	});
	test("More views names the advanced view that is chosen", () => {
		expect(moreViewsLabel("progress")).toBe("More views");
		expect(moreViewsLabel("terminal")).toBe("Terminal");
	});
});
