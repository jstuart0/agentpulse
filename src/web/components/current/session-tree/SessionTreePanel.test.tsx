import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { row } from "../session-list/session-list-test-utils.js";
import { SessionListModeToggle } from "./SessionListModeToggle.js";
import { type RenderCtx, renderLevel } from "./SessionTreePanel.js";
import { type NodeView, buildItems } from "./session-tree-model.js";

const sessionIn = (id: string, projectId: string) =>
	({ ...row(id), projectId }) as ReturnType<typeof row>;
const ready = (rows: ReturnType<typeof row>[], total = rows.length): NodeView => ({
	status: "ready",
	rows,
	total,
});
const projects = [
	{ id: "a", name: "Alpha" },
	{ id: "b", name: "Beta" },
];

function html(
	expanded: string[],
	nodes: Record<string, NodeView>,
	stop: string | null,
	currentId: string | null = null,
) {
	const items = buildItems(projects, new Set(expanded), nodes, null);
	const ctx: RenderCtx = {
		stop,
		currentId,
		toggle: () => {},
		onPick: () => {},
		press: () => {},
		focusItem: () => {},
	};
	return renderToStaticMarkup(
		<MemoryRouter>
			<ul role="tree" aria-label="Sessions by project">
				{renderLevel(items, ctx)}
			</ul>
		</MemoryRouter>,
	);
}

describe("tree markup", () => {
	const nodes = { a: ready([sessionIn("s1", "a"), sessionIn("s2", "a")], 30) };
	const out = html(["a"], nodes, "s:a:s1", "s1");

	test("a tree of treeitems, a group per open node, and aria-owns pointing at it", () => {
		expect(out).toContain('role="tree"');
		expect((out.match(/role="treeitem"/g) ?? []).length).toBe(6);
		expect(out).toContain('role="group" id="g:a"');
		expect(out).toContain('aria-owns="g:a"');
		expect(out).not.toContain('id="g:b"');
	});

	test("levels, set sizes and positions", () => {
		expect(out).toMatch(
			/data-tree-item="p:a"[^>]*aria-level="1"[^>]*aria-setsize="2"[^>]*aria-posinset="1"/,
		);
		expect(out).toMatch(
			/data-tree-item="p:b"[^>]*aria-level="1"[^>]*aria-setsize="2"[^>]*aria-posinset="2"/,
		);
		expect(out).toMatch(
			/data-tree-item="s:a:s2"[^>]*aria-level="2"[^>]*aria-setsize="4"[^>]*aria-posinset="2"/,
		);
	});

	test("aria-expanded is on every project and only on projects", () => {
		expect(out).toMatch(/data-tree-item="p:a"[^>]*aria-expanded="true"/);
		expect(out).toMatch(/data-tree-item="p:b"[^>]*aria-expanded="false"/);
		expect((out.match(/aria-expanded=/g) ?? []).length).toBe(2);
	});

	test("one tab stop: exactly one item has tabindex 0", () => {
		expect((out.match(/tabindex="0"/g) ?? []).length).toBe(1);
		expect(out).toMatch(
			/tabindex="0"[^>]*data-tree-item="s:a:s1"|data-tree-item="s:a:s1"[^>]*tabindex="0"/,
		);
		expect((out.match(/tabindex="-1"/g) ?? []).length).toBe(5);
	});

	test("sessions are links, the page's own session is marked current, and the truncation words and link follow", () => {
		expect(out).toContain('href="/sessions/s1"');
		expect(out).toMatch(
			/aria-current="page"[^>]*data-tree-item="s:a:s1"|data-tree-item="s:a:s1"[^>]*aria-current="page"/,
		);
		expect(out).toContain("Showing the 25 most recent");
		expect(out).toContain("See all on the dashboard");
	});

	test("an empty node says so; notes are disabled items", () => {
		const empty = html(["b"], { b: ready([]) }, "p:a");
		expect(empty).toContain("No recent sessions");
		expect(empty).toMatch(/aria-disabled="true"[^>]*>No recent sessions/);
	});
});

describe("rows", () => {
	test("See all opens the dashboard on that project, not a text search", () => {
		const out = html(["a"], { a: ready([sessionIn("s1", "a")], 30) }, null);
		expect(out).toMatch(/href="\/\?project=a"[^>]*>See all on the dashboard/);
		expect(out).not.toContain("search=");
	});

	test("a session row has the By status list's gap, so the two arrangements share a row height", () => {
		const out = html(["a"], { a: ready([sessionIn("s1", "a")]) }, null);
		const link = out.match(/<a [^>]*data-tree-item="s:a:s1"[^>]*>/)?.[0] ?? "";
		expect(link).toContain("gap-0.5");
		expect(link).not.toContain("gap-2");
	});
});

describe("Settings control", () => {
	test("a labelled radio group with both arrangements", () => {
		const out = renderToStaticMarkup(<SessionListModeToggle />);
		expect(out).toContain("<legend");
		expect(out).toContain("Session list");
		expect(out).toContain("By status");
		expect(out).toContain("Project tree");
		expect((out.match(/type="radio"/g) ?? []).length).toBe(2);
		expect((out.match(/checked/g) ?? []).length).toBe(1);
	});
});
