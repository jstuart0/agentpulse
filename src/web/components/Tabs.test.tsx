import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TAB_TARGET_CLASS, Tabs, focusAfterRemoval, nextTabId, tabPanelProps } from "./Tabs.js";

describe("nextTabId", () => {
	const ids = ["a", "b", "c"];
	test("arrows move and wrap; Home and End jump", () => {
		expect(nextTabId(ids, "a", "ArrowRight")).toBe("b");
		expect(nextTabId(ids, "c", "ArrowRight")).toBe("a");
		expect(nextTabId(ids, "a", "ArrowLeft")).toBe("c");
		expect(nextTabId(ids, "b", "Home")).toBe("a");
		expect(nextTabId(ids, "b", "End")).toBe("c");
		expect(nextTabId(ids, "b", "x")).toBeNull();
	});
});

describe("focusAfterRemoval", () => {
	test("focus moves to a remaining tab when the focused one disappears, and stays otherwise", () => {
		expect(focusAfterRemoval(["a", "b", "c"], ["a", "c"], "b", null)).toBe("c");
		expect(focusAfterRemoval(["a", "b", "c"], ["a", "b", "c"], "b", "a")).toBeNull();
	});
});

describe("Tabs markup", () => {
	const html = renderToStaticMarkup(
		<Tabs
			idPrefix="t"
			label="Things"
			active="b"
			onSelect={() => {}}
			tabClassName={() => "x"}
			tabs={[
				{ id: "a", content: "A" },
				{ id: "b", content: "B" },
			]}
		/>,
	);
	test("one tablist, each tab names its panel, only the selected tab is a tab stop", () => {
		expect(html.match(/role="tablist"/g)).toHaveLength(1);
		expect(html).toContain('id="t-tab-b"');
		expect(html).toContain('aria-controls="t-panel-b"');
		expect(html).toMatch(/id="t-tab-b"[^>]*aria-selected="true"[^>]*tabindex="0"/);
		expect(html).toMatch(/id="t-tab-a"[^>]*aria-selected="false"[^>]*tabindex="-1"/);
	});
	test("the panel points back at its tab", () => {
		expect(tabPanelProps("t", "b")).toEqual({
			role: "tabpanel",
			id: "t-panel-b",
			"aria-labelledby": "t-tab-b",
		});
	});
	test("every tab is a 44px target below md and 32px above", () => {
		expect(TAB_TARGET_CLASS).toBe("min-h-11 min-w-11 md:min-h-8 md:min-w-8");
		expect(html.match(new RegExp(TAB_TARGET_CLASS, "g"))).toHaveLength(2);
	});
});
