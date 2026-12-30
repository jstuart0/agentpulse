import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "../../../shared/types.js";
import { detailEdit, edit, indexPage, prompt, summary } from "../../test-utils/file-changes.js";
import {
	COPY,
	type EditDetail,
	appendOlder,
	applyRefresh,
	buildSections,
	drawFile,
	fileRowName,
	fileStatus,
	fromPage,
	olderAnnouncement,
	promptText,
	rekeyOpen,
	sameList,
	shortPath,
	showMoreEditsLabel,
	supportNotes,
} from "./file-changes-view.js";
import { newestEditEventId } from "./newest-edit.js";

const ids = (rows: { eventId: number }[]) => rows.map((r) => r.eventId);

describe("sections", () => {
	test("newest prompt first; a prompt with no edit row is left out", () => {
		const sections = buildSections(
			fromPage(indexPage([prompt(1), prompt(3), prompt(5)], [edit(2), edit(6)])),
		);
		expect(sections.map((s) => s.prompt?.eventId)).toEqual([5, 1]);
	});

	test("a prompt split across pages joins into one group and its open file moves with it", () => {
		const newest = fromPage(indexPage([prompt(9)], [edit(6), edit(10)], 6));
		const before = buildSections(newest);
		expect(before.map((s) => s.prompt?.eventId ?? null)).toEqual([9, null]);
		const open = new Set([before[1]?.files[0]?.key as string]);
		const joined = appendOlder(newest, indexPage([prompt(2)], [edit(3)]));
		const after = buildSections(joined);
		expect(after.map((s) => s.prompt?.eventId)).toEqual([9, 2]);
		expect(after[1]?.files[0]?.editIds).toEqual([3, 6]);
		expect(joined.nextBeforeId).toBeNull();
		expect([...rekeyOpen(open, before, after)]).toEqual([after[1]?.files[0]?.key as string]);
	});

	test("counts, a whole write never adds to +, and the row's words", () => {
		const [section] = buildSections(
			fromPage(
				indexPage(
					[prompt(1)],
					[
						edit(2, [summary("/repo/src/a.ts", { added: 3, removed: 1 })]),
						edit(3, [summary("/repo/src/a.ts", { added: 2, removed: 0 })]),
						edit(4, [
							summary("/repo/new.ts", { op: "write", added: 0, removed: 0, writtenLines: 12 }),
						]),
					],
				),
			),
		);
		expect(section?.summary).toBe("2 files · +5 \u22121 · 1 whole file written");
		const [a, written] = section?.files ?? [];
		expect(fileRowName(a as never, "/repo")).toBe("src/a.ts, 2 edits, 5 lines added, 1 removed");
		expect(written?.counts).toBe("1 edit · 12 lines written");
	});

	test("a write on its own shows no + or \u2212, and unknown counts are said", () => {
		const [section] = buildSections(
			fromPage(
				indexPage(
					[prompt(1)],
					[edit(2, [summary("w", { op: "write", added: 0, removed: 0, writtenLines: 1 })])],
				),
			),
		);
		expect(section?.summary).toBe("1 file · 1 whole file written");
		const [uncounted] = buildSections(
			fromPage(indexPage([prompt(1)], [edit(2, [summary("u", { added: null, removed: null })])])),
		);
		expect(uncounted?.files[0]?.counts).toBe("1 edit · line counts not worked out");
		expect(uncounted?.summary).toBe("1 file · some lines not counted");
	});

	const bucket = (n: number, more: Parameters<typeof edit>[2]) =>
		buildSections(
			fromPage(
				indexPage(
					[prompt(1)],
					Array.from({ length: n }, (_, i) => edit(2 + i, [], more)),
				),
			),
		)[0];

	const unreadable = "1 edit was recorded, but its details can't be shown.";
	const unreadableTwo = "2 edits were recorded, but their details can't be shown.";
	const cases: [Parameters<typeof edit>[2], string, string][] = [
		[{ result: "failed", content: null }, "1 edit failed.", "2 edits failed."],
		[
			{ result: "unconfirmed", content: null },
			"1 edit's result wasn't recorded.",
			"2 edits' results weren't recorded.",
		],
		[
			{ content: "too_large" },
			"1 edit too large to read; file not shown.",
			"2 edits too large to read; files not shown.",
		],
		[{ content: "withheld" }, unreadable, unreadableTwo],
		[{ content: "missing" }, unreadable, unreadableTwo],
		[{ content: "unreadable" }, unreadable, unreadableTwo],
	];
	test.each(cases)("bucket %o", (more, one, two) => {
		expect(bucket(1, more)?.bucketLines).toEqual([one]);
		expect(bucket(2, more)?.bucketLines).toEqual([two]);
	});

	test("a prompt whose edits only failed or weren't confirmed is listed and says so", () => {
		const section = bucket(2, { result: "failed", content: null });
		expect(section).toMatchObject({ noneConfirmed: true, summary: null, files: [] });
		expect(bucket(1, { content: "too_large" })?.noneConfirmed).toBe(false);
	});
});

describe("refresh", () => {
	const list = fromPage(indexPage([prompt(10)], [edit(11), edit(20)], 5));

	test("a page that meets the list keeps older rows and the lower cursor", () => {
		const next = applyRefresh(list, indexPage([], [edit(20), edit(25)], 15));
		expect(ids(next.edits)).toEqual([11, 20, 25]);
		expect(ids(next.prompts)).toEqual([10]);
		expect(next.nextBeforeId).toBe(5);
		expect(
			applyRefresh(list, indexPage([prompt(10)], [edit(11), edit(20)])).nextBeforeId,
		).toBeNull();
	});

	test("rows at or above the page's cursor are replaced by the page", () => {
		expect(ids(applyRefresh(list, indexPage([], [edit(25)], 20)).edits)).toEqual([11, 25]);
	});

	test("a page that doesn't meet the list replaces it", () => {
		const next = applyRefresh(list, indexPage([prompt(40)], [edit(41)], 30));
		expect(ids(next.edits)).toEqual([41]);
		expect(ids(next.prompts)).toEqual([40]);
		expect(next.nextBeforeId).toBe(30);
	});

	test("the same page again changes nothing", () => {
		expect(
			sameList(applyRefresh(list, indexPage([prompt(10)], [edit(11), edit(20)], 5)), list),
		).toBe(true);
	});
});

describe("words", () => {
	test("at most one sentence about the agent, and a fork's replaces both", () => {
		const notes = (agentType: string, managed: boolean, fork = false) =>
			supportNotes({ agentType, managed, fork });
		expect(notes("claude_code", true)).toEqual([COPY.caveat]);
		expect(notes("codex_cli", false)).toEqual([COPY.caveat, COPY.codex]);
		expect(notes("codex_cli", true)).toEqual([COPY.caveat, COPY.managedCodex]);
		expect(notes("claude_code", true, true)).toEqual([COPY.fork]);
	});

	test("paths shorten only at a separator, never with `..`", () => {
		expect(shortPath("/a/b/c.ts", "/a/b")).toBe("c.ts");
		expect(shortPath("/a/b/c.ts", "/a/b/")).toBe("c.ts");
		expect(shortPath("/a/bc", "/a/b")).toBe("/a/bc");
		expect(shortPath("/a/b/../x", "/a/b")).toBe("/a/b/../x");
		expect(shortPath("/other/c", "/a/b")).toBe("/other/c");
		expect(shortPath("C:\\w\\c.ts", "C:\\w")).toBe("c.ts");
		expect(shortPath("/a/b", null)).toBe("/a/b");
	});

	test("prompt headings and small counts", () => {
		expect(promptText(prompt(1, null))).toBe("Prompt with no text");
		expect(promptText({ ...prompt(1, "a\nb\u202e"), excerptCut: true })).toBe("a b[U+202E]…");
		expect(olderAnnouncement({ prompts: 1, edits: 1, more: false })).toBe("Added 1 prompt.");
		expect(olderAnnouncement({ prompts: 2, edits: 3, more: true })).toBe("Added 2 prompts.");
		expect(showMoreEditsLabel(1)).toBe("Show 1 more edit");
	});

	test("only a finished edit call counts as a newer edit on the page", () => {
		const event = (id: number, eventType: string, toolName: string) =>
			({ id, eventType, toolName }) as SessionEvent;
		expect(
			newestEditEventId([
				event(1, "PostToolUse", "Edit"),
				event(2, "PostToolUseFailure", "patch"),
				event(3, "PostToolUse", "Bash"),
				event(4, "PreToolUse", "Write"),
			]),
		).toBe(2);
	});
});

describe("the expanded file", () => {
	const row = { path: "/repo/a.ts", editIds: [1, 2, 3] };

	test("edits in order with their place, a gone one said, an unasked one skipped", () => {
		const details = new Map<number, EditDetail>([
			[1, detailEdit(1)],
			[3, "gone"],
		]);
		const drawn = drawFile(row, details);
		expect(drawn.map((e) => e.heading)).toEqual(["Edit 1 of 3", null, "Edit 3 of 3"]);
		expect(drawn[0]?.blocks[0]?.lines.map((l) => l.kind)).toEqual(["remove", "add"]);
		expect(drawn[1]?.notes).toEqual(["Edit 2 isn't loaded."]);
		expect(drawn[2]?.notes).toEqual([COPY.gone]);
	});

	test("one budget covers the whole file", () => {
		const changed = (id: number) => detailEdit(id, "a\nb\nc", "a\nx\nc\nd");
		const drawn = drawFile(
			row,
			new Map([
				[1, changed(1)],
				[2, changed(2)],
			]),
			// The first diff takes 13 steps.
			{ steps: 20 },
		);
		expect(drawn[0]?.blocks[0]?.note).toBeNull();
		expect(drawn[1]?.blocks[0]?.note).toBe("Too different to compare line by line");
	});

	test("labels for masked, cut, replaced everywhere and a written file", () => {
		const details = new Map<number, EditDetail>([
			[
				1,
				{
					eventId: 1,
					masked: true,
					cut: true,
					files: [
						{
							path: "/repo/a.ts",
							op: "edit",
							blocks: [
								{ kind: "replace", before: "k=[REDACTED]", after: "k=[REDACTED]" },
								{ kind: "replace", before: "a", after: "b", everywhere: true },
								{ kind: "text", text: "one\ntwo\n" },
							],
						},
						{ path: "/repo/other.ts", op: "delete", blocks: [] },
					],
				},
			],
		]);
		const [drawn] = drawFile({ path: "/repo/a.ts", editIds: [1] }, details);
		expect(drawn?.heading).toBeNull();
		expect(drawn?.notes).toEqual([COPY.masked, COPY.cut]);
		expect(drawn?.blocks.map((b) => b.note)).toEqual([
			COPY.maskedSame,
			COPY.everywhere,
			"2 lines written",
		]);
		expect(drawn?.blocks[2]?.lines.map((l) => l.kind)).toEqual(["context", "context"]);
	});

	test("what more to offer", () => {
		const held = {
			details: new Map<number, EditDetail>([[1, "gone"]]),
			pending: new Set<number>(),
			failed: new Set<number>(),
		};
		const many = Array.from({ length: 30 }, (_, i) => i + 1);
		expect(fileStatus(many, held)).toEqual({ loading: false, failed: false, more: 20 });
		expect(fileStatus([1, 2], held).more).toBe(1);
		expect(fileStatus([1, 2], { ...held, pending: new Set([2]) })).toMatchObject({
			loading: true,
			more: 0,
		});
		expect(fileStatus([1, 2], { ...held, failed: new Set([2]) })).toMatchObject({
			failed: true,
			more: 0,
		});
	});
});

describe("what a Copilot session may get wrong", () => {
	test("says a failed edit may be listed, for Copilot only", () => {
		const notes = (agentType: string) => supportNotes({ agentType, managed: false, fork: false });
		const note = "Copilot doesn't always report a failed edit, so one may be listed here.";
		expect(notes("copilot_cli")).toEqual([COPY.caveat, note]);
		for (const agentType of ["claude_code", "codex_cli", "opencode"]) {
			expect(notes(agentType)).not.toContain(note);
		}
	});
});

describe("edits missing from the middle of an open file", () => {
	const editIds = Array.from({ length: 60 }, (_, i) => i + 1);
	const row = { path: "/repo/a.ts", editIds };
	const held = (ids: number[]) => new Map(ids.map((id) => [id, detailEdit(id)]));
	const range = (from: number, to: number) => editIds.slice(from - 1, to);

	test("are named where they belong; edits after the last loaded one are not", () => {
		const drawn = drawFile(row, held([...range(2, 20), ...range(31, 50)]));
		expect(drawn.filter((e) => e.missing).map((e) => [e.notes, e.missing?.button])).toEqual([
			[["Edit 1 isn't loaded."], "Load edit 1"],
			[["Edits 21 to 30 aren't loaded."], "Load edits 21 to 30"],
		]);
		expect(drawn[20]?.missing?.from).toBe(21);
		expect(drawn[19]?.heading).toBe("Edit 20 of 60");
		expect(drawn[21]?.heading).toBe("Edit 31 of 60");
		expect(drawn.at(-1)?.heading).toBe("Edit 50 of 60");
	});

	test("a long gap is offered a batch at a time", () => {
		const gap = drawFile(row, held([1, 60])).find((e) => e.missing);
		expect(gap?.notes).toEqual(["Edits 2 to 59 aren't loaded."]);
		expect(gap?.missing?.button).toBe("Load edits 2 to 21");
	});

	test("Show more counts only the edits after the last loaded one", () => {
		const status = (ids: number[]) =>
			fileStatus(editIds, { details: held(ids), pending: new Set(), failed: new Set() });
		expect(status([1, 50]).more).toBe(10);
		expect(status([1, 60]).more).toBe(0);
	});
});

describe("what Load older found", () => {
	test("nothing, with more to read, says to keep looking", () => {
		expect(olderAnnouncement({ prompts: 0, edits: 0, more: true })).toBe(
			"No edits in that stretch. Load older to keep looking.",
		);
	});

	test("edits for a prompt already listed are counted as edits", () => {
		expect(olderAnnouncement({ prompts: 0, edits: 2, more: true })).toBe("Added 2 edits.");
		expect(olderAnnouncement({ prompts: 0, edits: 0, more: false })).toBe(
			"No more prompts with edits found.",
		);
	});

	test("a file written whole is counted in those words", () => {
		const written = (path: string) =>
			summary(path, { op: "write", added: 0, removed: 0, writtenLines: 4 });
		const of = (files: ReturnType<typeof written>[]) =>
			buildSections(fromPage(indexPage([prompt(1)], [edit(2, files)])))[0]?.summary;
		expect(of([written("/a")])).toBe("1 file · 1 whole file written");
		expect(of([written("/a"), written("/b")])).toBe("2 files · 2 whole files written");
	});
});

describe("counts that aren't a line comparison", () => {
	const of = (files: ReturnType<typeof summary>[]) =>
		buildSections(fromPage(indexPage([prompt(1)], [edit(2, files)])))[0];

	test("read as about, on the row, in its name and in the prompt's total", () => {
		const section = of([
			summary("/a", { added: 5002, removed: 5000, exact: false }),
			summary("/b", { added: 2, removed: 1 }),
		]);
		expect(section?.files[0]?.counts).toBe("1 edit · about +5002 \u22125000");
		expect(section?.files[0]?.spoken).toBe("1 edit, about 5002 lines added, 5000 removed");
		expect(section?.files[1]?.counts).toBe("1 edit · +2 \u22121");
		expect(section?.summary).toBe("2 files · about +5004 \u22125001");
	});
});

describe("a notebook cell", () => {
	const cell = (op: "added" | "deleted" | "replaced", more = {}) =>
		summary("/n.ipynb", { op: "notebook", cell: op, added: 0, removed: 0, ...more });
	const of = (files: ReturnType<typeof summary>[]) =>
		buildSections(fromPage(indexPage([prompt(1)], [edit(2, files)])))[0];

	test("is named by what happened to it", () => {
		expect(of([cell("added", { writtenLines: 2 })])?.files[0]?.counts).toBe(
			"1 edit · Notebook cell added · 2 lines written",
		);
		expect(of([cell("replaced")])?.files[0]?.counts).toBe("1 edit · Notebook cell replaced");
	});

	test("a deletion shows no zero diff and adds none to the total", () => {
		const section = of([cell("deleted")]);
		expect(section?.files[0]?.counts).toBe("1 edit · Notebook cell deleted");
		expect(section?.files[0]?.spoken).toBe("1 edit, Notebook cell deleted");
		expect(section?.summary).toBe("1 file");
		const drawn = drawFile(
			{ path: "/n.ipynb", editIds: [2] },
			new Map<number, EditDetail>([
				[
					2,
					{
						eventId: 2,
						cut: false,
						masked: false,
						files: [{ path: "/n.ipynb", op: "notebook", cell: "deleted", blocks: [] }],
					},
				],
			]),
		);
		expect(drawn[0]?.notes).toEqual(["Notebook cell deleted"]);
		expect(drawn[0]?.blocks).toEqual([]);
	});
});

describe("an edit of the final line break alone", () => {
	test("is said in the open file, and only then", () => {
		const note = (before: string, after: string) =>
			drawFile(
				{ path: "/repo/a.ts", editIds: [1] },
				new Map([[1, detailEdit(1, before, after)]]),
			)[0]?.blocks[0]?.note;
		expect(note("a", "a\n")).toBe("Only the final line break changed.");
		expect(note("a\nb\n", "a\nb")).toBe("Only the final line break changed.");
		expect(note("a", "a")).toBeNull();
		expect(note("a", "b\n")).toBeNull();
	});
});

describe("what an OpenCode session may get wrong", () => {
	test("says both, for OpenCode only", () => {
		const notes = (agentType: string) => supportNotes({ agentType, managed: false, fork: false });
		const note =
			"An OpenCode edit that was stopped may be listed here, and edits after an image-only prompt appear under the prompt before it.";
		expect(notes("opencode")).toEqual([COPY.caveat, note]);
		expect(notes("claude_code")).toEqual([COPY.caveat]);
	});
});

describe("an edit that changed no line", () => {
	test("shows no zero counts, on its row or in the prompt's total", () => {
		const section = buildSections(
			fromPage(indexPage([prompt(1)], [edit(2, [summary("/a", { added: 0, removed: 0 })])])),
		)[0];
		expect(section?.files[0]?.counts).toBe("1 edit");
		expect(section?.files[0]?.spoken).toBe("1 edit");
		expect(section?.summary).toBe("1 file");
	});
});
