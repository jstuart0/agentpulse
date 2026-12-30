import { describe, expect, test } from "bun:test";
import { isPreexistingPreferenceKey } from "../../../lib/ui-variant.js";
import { sessionListModeKey, sessionTreeExpandedKey } from "../session-list/nav-prefs.js";
import { row } from "../session-list/session-list-test-utils.js";
import { MAX_EXPANDED, capExpanded, parseArrangement, parseExpanded } from "./list-mode.js";
import {
	type NodeView,
	type ProjectRef,
	type TreeItem,
	buildItems,
	extendBuffer,
	isTypeAheadKey,
	keyboardStep,
	orderLike,
	tabStopId,
	typeAheadTarget,
	withExpanded,
} from "./session-tree-model.js";

const projects: ProjectRef[] = [
	{ id: "b", name: "billing" },
	{ id: "a", name: "Alpha" },
	{ id: "c", name: "console" },
];
const inProject = (id: string, projectId: string, name = `name ${id}`) =>
	({ ...row(id), projectId, displayName: name }) as ReturnType<typeof row>;
const ready = (rows: ReturnType<typeof row>[], total = rows.length): NodeView => ({
	status: "ready",
	rows,
	total,
});

function build(expanded: string[], nodes: Record<string, NodeView> = {}, current = null) {
	return buildItems(projects, new Set(expanded), nodes, current);
}
const ids = (items: TreeItem[]) => items.map((i) => i.id);

describe("the tree's items", () => {
	test("projects are by name, ignoring case; collapsed nodes show no children", () => {
		const items = build([]);
		expect(items.map((i) => i.label)).toEqual(["Alpha", "billing", "console"]);
		expect(items.every((i) => i.kind === "project" && i.level === 1)).toBe(true);
		expect(items.map((i) => [i.posInSet, i.setSize])).toEqual([
			[1, 3],
			[2, 3],
			[3, 3],
		]);
	});

	test("an open node lists its sessions at level 2 with their own set size and position", () => {
		const items = build(["b"], { b: ready([inProject("s1", "b"), inProject("s2", "b")]) });
		expect(ids(items)).toEqual(["p:a", "p:b", "s:b:s1", "s:b:s2", "p:c"]);
		const kids = items.filter((i) => i.kind === "session");
		expect(kids.map((k) => [k.level, k.posInSet, k.setSize])).toEqual([
			[2, 1, 2],
			[2, 2, 2],
		]);
		expect(items.find((i) => i.id === "p:b")).toMatchObject({ expanded: true, groupId: "g:b" });
	});

	test("a node asks nothing until opened: no node state means a collapsed node shows nothing", () => {
		expect(build([], { b: ready([inProject("s1", "b")]) }).length).toBe(3);
	});

	test("loading, failed and empty states are items of their own", () => {
		expect(
			build(["b"], { b: { status: "loading", rows: null, total: null } }).map((i) => i.label),
		).toContain("Loading sessions…");
		const failed = build(["b"], { b: { status: "failed", rows: null, total: null } });
		expect(failed.filter((i) => i.projectId === "b").map((i) => i.kind)).toEqual([
			"project",
			"note",
			"retry",
		]);
		expect(build(["b"], { b: ready([]) }).map((i) => i.label)).toContain("No recent sessions");
	});

	test("more sessions than the node shows: the note and the dashboard link follow the rows, once", () => {
		const rows = Array.from({ length: 25 }, (_, i) => inProject(`s${i}`, "b"));
		const items = build(["b"], { b: ready(rows, 40) });
		const tail = items.filter((i) => i.projectId === "b").slice(-2);
		expect(tail.map((i) => [i.kind, i.label])).toEqual([
			["note", "Showing the 25 most recent"],
			["seeAll", "See all on the dashboard"],
		]);
		const exact = build(["b"], { b: ready(rows, 25) });
		expect(exact.some((i) => i.kind === "seeAll")).toBe(false);
	});

	test("the page's own session is listed in its project even when it is past the rows, placed by recency and marked", () => {
		const at = (id: string, t: string) => ({ ...inProject(id, "b"), lastActivityAt: t });
		const rows = [at("new", "2026-12-30 12:00:00"), at("old", "2026-12-30 08:00:00")];
		const place = (cur: ReturnType<typeof at>) =>
			buildItems(projects, new Set(["b"]), { b: ready(rows) }, cur).filter(
				(i) => i.kind === "session",
			);
		expect(place(at("cur", "2026-12-30 10:00:00")).map((i) => i.id)).toEqual([
			"s:b:new",
			"s:b:cur",
			"s:b:old",
		]);
		const oldest = place(at("cur", "2026-12-29 10:00:00"));
		expect(oldest.map((i) => i.id)).toEqual(["s:b:new", "s:b:old", "s:b:cur"]);
		expect(oldest.map((i) => (i.kind === "session" ? i.outsideRows : null))).toEqual([
			false,
			false,
			true,
		]);
		const other = buildItems(
			projects,
			new Set(["b"]),
			{ b: ready([inProject("s1", "b")]) },
			inProject("x", "a"),
		);
		expect(other.filter((i) => i.kind === "session").length).toBe(1);
	});
});

describe("keyboard model", () => {
	const items = build(["b"], { b: ready([inProject("s1", "b"), inProject("s2", "b")]) });
	// p:a, p:b (open), s:b:s1, s:b:s2, p:c
	test("Down and Up move one visible item and stop at the ends", () => {
		expect(keyboardStep(items, "p:a", "ArrowDown")).toEqual({ focus: "p:b" });
		expect(keyboardStep(items, "p:b", "ArrowDown")).toEqual({ focus: "s:b:s1" });
		expect(keyboardStep(items, "p:c", "ArrowDown")).toEqual({ focus: "p:c" });
		expect(keyboardStep(items, "p:a", "ArrowUp")).toEqual({ focus: "p:a" });
		expect(keyboardStep(items, "p:c", "ArrowUp")).toEqual({ focus: "s:b:s2" });
	});
	test("Home and End go to the first and last visible item", () => {
		expect(keyboardStep(items, "s:b:s1", "Home")).toEqual({ focus: "p:a" });
		expect(keyboardStep(items, "s:b:s1", "End")).toEqual({ focus: "p:c" });
	});
	test("Right opens a closed node, then moves into an open one; it does nothing on a session", () => {
		expect(keyboardStep(items, "p:a", "ArrowRight")).toEqual({ expand: "a" });
		expect(keyboardStep(items, "p:b", "ArrowRight")).toEqual({ focus: "s:b:s1" });
		expect(keyboardStep(items, "s:b:s1", "ArrowRight")).toEqual({});
	});
	test("Right on an open node with nothing under it stays put", () => {
		const bare = build(["a"], {});
		const only = bare.filter((i) => i.projectId !== "a" || i.kind === "project");
		expect(keyboardStep(only, "p:a", "ArrowRight")).toEqual({});
	});
	test("Left closes an open node, moves from a child to its parent, and does nothing on a closed node", () => {
		expect(keyboardStep(items, "p:b", "ArrowLeft")).toEqual({ collapse: "b" });
		expect(keyboardStep(items, "s:b:s2", "ArrowLeft")).toEqual({ focus: "p:b" });
		expect(keyboardStep(items, "p:a", "ArrowLeft")).toEqual({});
	});
	test("Enter and Space toggle a project, open a session, and do nothing on a note", () => {
		expect(keyboardStep(items, "p:a", "Enter")).toEqual({ expand: "a" });
		expect(keyboardStep(items, "p:b", " ")).toEqual({ collapse: "b" });
		expect(keyboardStep(items, "s:b:s1", "Enter")).toEqual({ activate: "s:b:s1" });
		const withNote = build(["b"], { b: ready([]) });
		expect(keyboardStep(withNote, "n:empty:b", "Enter")).toEqual({});
	});
	test("with nothing focused, a movement key lands on the first item; an empty tree does nothing", () => {
		expect(keyboardStep(items, null, "ArrowDown")).toEqual({ focus: "p:a" });
		expect(keyboardStep([], null, "ArrowDown")).toEqual({});
	});
});

describe("type-ahead", () => {
	const items = build(["b"], {
		b: ready([inProject("s1", "b", "build api"), inProject("s2", "b", "bugfix")]),
	});
	// Alpha, billing, build api, bugfix, console
	test("a letter goes to the next name that starts with it, and cycles", () => {
		expect(typeAheadTarget(items, "p:a", "b")).toBe("p:b");
		expect(typeAheadTarget(items, "p:b", "b")).toBe("s:b:s1");
		expect(typeAheadTarget(items, "s:b:s2", "b")).toBe("p:b");
	});
	test("several letters narrow from the focused item and ignore case", () => {
		expect(typeAheadTarget(items, "p:b", "bu")).toBe("s:b:s1");
		expect(typeAheadTarget(items, "p:a", "BUG".toLowerCase())).toBe("s:b:s2");
		expect(typeAheadTarget(items, "p:a", "zz")).toBeNull();
	});
	test("a repeated letter cycles instead of searching for 'bb'", () => {
		expect(typeAheadTarget(items, "p:b", "bb")).toBe("s:b:s1");
	});
	test("notes and actions are not names", () => {
		const noted = build(["b"], { b: ready([]) });
		expect(typeAheadTarget(noted, "p:b", "n")).toBeNull();
	});
	test("the prefix lives for 700 ms; a space counts only inside a live prefix; commands don't type", () => {
		const first = extendBuffer({ text: "", at: 0 }, "B", 1000);
		expect(first.text).toBe("b");
		expect(extendBuffer(first, "u", 1500).text).toBe("bu");
		expect(extendBuffer(first, "u", 1800).text).toBe("u");
		expect(isTypeAheadKey({ key: " " }, first, 1500)).toBe(true);
		expect(isTypeAheadKey({ key: " " }, first, 2000)).toBe(false);
		expect(isTypeAheadKey({ key: "a", ctrlKey: true }, first, 1100)).toBe(false);
		expect(isTypeAheadKey({ key: "ArrowDown" }, first, 1100)).toBe(false);
	});
});

describe("tab stop, order and the open-node list", () => {
	const items = build(["b"], { b: ready([inProject("s1", "b")]) });
	test("exactly one tab stop: the focused item, else the page's own session, else the first", () => {
		expect(tabStopId(items, "p:c", "s1")).toBe("p:c");
		expect(tabStopId(items, null, "s1")).toBe("s:b:s1");
		expect(tabStopId(items, "gone", null)).toBe("p:a");
		expect(tabStopId([], null, null)).toBeNull();
	});
	test("orderLike keeps the order rows were last shown in and puts new rows after", () => {
		const rows = [row("n"), row("b"), row("a")];
		expect(orderLike(rows, ["a", "b"]).map((r) => r.sessionId)).toEqual(["a", "b", "n"]);
	});
	test("opening a node moves it to the newest end and the list is capped, oldest dropped", () => {
		expect(withExpanded(["a", "b"], "a", 50)).toEqual(["b", "a"]);
		const many = Array.from({ length: MAX_EXPANDED }, (_, i) => `p${i}`);
		const next = withExpanded(many, "new", MAX_EXPANDED);
		expect(next.length).toBe(MAX_EXPANDED);
		expect(next[0]).toBe("p1");
		expect(next.at(-1)).toBe("new");
	});
});

describe("what is stored", () => {
	test("both keys are per viewer, under the layout-navigation prefix, which the cohort snapshot already ignores, and never make a browser look already in use", () => {
		expect(sessionListModeKey("u1")).toBe("agentpulse.layoutNav.sessionListMode.u1");
		expect(sessionTreeExpandedKey(null)).toBe("agentpulse.layoutNav.sessionTreeExpanded.anon");
		for (const key of [
			sessionListModeKey("u1"),
			sessionTreeExpandedKey("u1"),
			sessionListModeKey(null),
		]) {
			expect(isPreexistingPreferenceKey(key), key).toBe(false);
		}
	});
	test("the arrangement is By status unless the stored value is exactly 'tree'", () => {
		expect(parseArrangement(null)).toBe("status");
		expect(parseArrangement("garbage")).toBe("status");
		expect(parseArrangement("tree")).toBe("tree");
	});
	test("the open nodes: only strings survive, repeats collapse, and the newest 50 are kept", () => {
		expect(parseExpanded(null)).toEqual([]);
		expect(parseExpanded("not json")).toEqual([]);
		expect(parseExpanded('{"a":1}')).toEqual([]);
		expect(parseExpanded('["a",1,"","a","b"]')).toEqual(["a", "b"]);
		const sixty = JSON.stringify(Array.from({ length: 60 }, (_, i) => `p${i}`));
		const kept = parseExpanded(sixty);
		expect(kept.length).toBe(50);
		expect(kept[0]).toBe("p10");
		expect(capExpanded(kept)).toEqual(kept);
	});
});
