import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EDIT_TOOL_NAMES, type RecordedFileChange } from "../../../shared/file-changes.js";
import { patchFilesOf } from "../ai/session-summary/command-class.js";
import {
	type Extraction,
	MAX_BLOCKS,
	MAX_FILES,
	PLUGIN_OMITTED_TEXT,
	PLUGIN_TRUNCATION_TEXT,
	extractFileChanges,
} from "./extract.js";

function recorded(got: Extraction): Extract<Extraction, { state: "recorded" }> {
	if (got.state !== "recorded") throw new Error(`expected recorded, got ${got.state}`);
	return got;
}
const files = (tool: string, input: unknown): RecordedFileChange[] =>
	recorded(extractFileChanges(tool, input)).files;
const patch = (...body: string[]) => ["*** Begin Patch", ...body, "*** End Patch"].join("\n");

const simplePatch = patch("*** Update File: a.ts", "@@", " keep", "-old", "+new");
const pair = { old_string: "a", new_string: "b" };

/** One case for every tool name the reader accepts. */
const BY_TOOL: Record<string, { input: unknown; op: string; path: string }> = {
	write: { input: { file_path: "/w", content: "x" }, op: "write", path: "/w" },
	edit: { input: { file_path: "/e", ...pair }, op: "edit", path: "/e" },
	multiedit: { input: { file_path: "/m", edits: [pair, pair] }, op: "edit", path: "/m" },
	notebookedit: {
		input: { notebook_path: "/n.ipynb", new_source: "print(1)", edit_mode: "insert" },
		op: "notebook",
		path: "/n.ipynb",
	},
	apply_patch: { input: { command: simplePatch }, op: "edit", path: "a.ts" },
	create: { input: { path: "/c", file_text: "x" }, op: "create", path: "/c" },
	patch: { input: { patchText: simplePatch }, op: "edit", path: "a.ts" },
};

describe("every edit tool", () => {
	test("has a case", () => {
		expect(Object.keys(BY_TOOL).sort()).toEqual([...EDIT_TOOL_NAMES].sort());
	});

	test.each(Object.entries(BY_TOOL))("%s", (tool, want) => {
		const [file] = files(tool, want.input);
		expect([file?.op, file?.path]).toEqual([want.op, want.path]);
		expect(file?.blocks.length).toBeGreaterThan(0);
	});

	test("the name's case doesn't matter, and other tools are unreadable", () => {
		expect(files("Edit", { file_path: "/e", ...pair })).toHaveLength(1);
		expect(extractFileChanges("Bash", { command: simplePatch }).state).toBe("unreadable");
		expect(extractFileChanges("constructor", {}).state).toBe("unreadable");
	});
});

describe("agents' key spellings", () => {
	test.each(["v1", "v2"])("OpenCode %s write fixture", (line) => {
		const fixture = JSON.parse(
			readFileSync(
				join(import.meta.dir, `../agents/__fixtures__/opencode/canonical/${line}/write-tool.json`),
				"utf8",
			),
		) as { outputs: { expected: Record<string, unknown> }[] };
		const post = fixture.outputs.find((o) => o.expected.hook_event_name === "PostToolUse");
		const input = post?.expected.tool_input as Record<string, string>;
		const [file] = files(post?.expected.tool_name as string, input);
		expect(file).toEqual({
			path: input.path as string,
			op: "write",
			blocks: [{ kind: "text", text: input.content as string }],
		});
	});

	test("camel and str spellings, and replace all", () => {
		expect(files("edit", { filePath: "/e", oldString: "a", newString: "b" })[0]?.blocks).toEqual([
			{ kind: "replace", before: "a", after: "b" },
		]);
		expect(
			files("edit", { path: "/e", old_str: "a", new_str: "b", replace_all: true })[0]?.blocks,
		).toEqual([{ kind: "replace", before: "a", after: "b", everywhere: true }]);
	});

	test("a notebook cell delete has no block", () => {
		expect(files("NotebookEdit", { notebook_path: "/n", edit_mode: "delete" })[0]?.blocks).toEqual(
			[],
		);
	});

	test("aliases that agree are one value, and aliases that disagree are unreadable", () => {
		expect(files("write", { filePath: "/a", path: "/a", content: "" })[0]?.path).toBe("/a");
		for (const input of [
			{ filePath: "/a", path: "/b", content: "x" },
			{ path: "/a", old_string: "1", oldString: "2", new_string: "3" },
			{ path: "/a", content: "1", file_text: "2" },
		]) {
			expect(extractFileChanges("write", input).state).toBe("unreadable");
		}
		expect(extractFileChanges("patch", { patchText: simplePatch, patch: "other" }).state).toBe(
			"unreadable",
		);
	});
});

const PATCH_CASES: Record<string, string> = {
	add: patch("*** Add File: new.ts", "+one", "+two"),
	update: simplePatch,
	move: patch("*** Update File: a.ts", "*** Move to: b.ts", "@@", "-x", "+y"),
	delete: patch("*** Delete File: gone.ts"),
	several: patch("*** Add File: n", "+1", "*** Delete File: d", "*** Update File: u", "@@", "+2"),
	crlf: patch("*** Update File: a.ts", "@@", "-x", "+y").replaceAll("\n", "\r\n"),
	heredoc: `apply_patch <<'EOF'\n${simplePatch}\nEOF`,
	two: `${simplePatch}\n${patch("*** Add File: z", "+z")}`,
	cut: "*** Begin Patch\n*** Update File: a.ts\n@@\n-old",
};

describe("patches", () => {
	test("add, update, move and delete", () => {
		expect(files("apply_patch", PATCH_CASES.add)).toEqual([
			{
				path: "new.ts",
				op: "create",
				blocks: [
					{
						kind: "patch",
						lines: [
							{ kind: "add", text: "one" },
							{ kind: "add", text: "two" },
						],
					},
				],
			},
		]);
		expect(files("apply_patch", PATCH_CASES.update)[0]?.blocks).toEqual([
			{
				kind: "patch",
				lines: [
					{ kind: "context", text: "keep" },
					{ kind: "remove", text: "old" },
					{ kind: "add", text: "new" },
				],
			},
		]);
		expect(files("apply_patch", PATCH_CASES.move)[0]).toMatchObject({
			path: "a.ts",
			movedTo: "b.ts",
		});
		expect(files("apply_patch", PATCH_CASES.delete)).toEqual([
			{ path: "gone.ts", op: "delete", blocks: [] },
		]);
	});

	test("each hunk is a block and a blank line inside one is context", () => {
		const got = files("apply_patch", patch("*** Update File: a", "@@", "+1", "", "@@", "-2"));
		expect(got[0]?.blocks).toEqual([
			{
				kind: "patch",
				lines: [
					{ kind: "add", text: "1" },
					{ kind: "context", text: "" },
				],
			},
			{ kind: "patch", lines: [{ kind: "remove", text: "2" }] },
		]);
	});

	test("the argv form, a string input and the other keys", () => {
		for (const input of [
			{ command: ["apply_patch", simplePatch] },
			{ command: simplePatch },
			{ input: simplePatch },
			{ patch: simplePatch },
			simplePatch,
		]) {
			expect(files("apply_patch", input)[0]?.path).toBe("a.ts");
		}
		expect(extractFileChanges("apply_patch", { command: ["rm", "-rf"] }).state).toBe("unreadable");
	});

	test("a whole patch isn't cut, and one without its end is", () => {
		expect(recorded(extractFileChanges("apply_patch", simplePatch)).cut).toBe(false);
		expect(recorded(extractFileChanges("apply_patch", PATCH_CASES.heredoc)).cut).toBe(false);
		expect(recorded(extractFileChanges("apply_patch", PATCH_CASES.cut)).cut).toBe(true);
	});

	test("a line that isn't part of the grammar marks the call cut", () => {
		const got = recorded(
			extractFileChanges("apply_patch", patch("*** Update File: a", "@@", "+1", "junk")),
		);
		expect(got.cut).toBe(true);
	});

	test("names the same paths as the summary's patch reader", () => {
		for (const text of Object.values(PATCH_CASES)) {
			expect(files("apply_patch", text).map((f) => f.path as string)).toEqual(patchFilesOf(text));
		}
	});

	test("a patch naming no file is unreadable", () => {
		expect(extractFileChanges("apply_patch", "echo hello").state).toBe("unreadable");
		expect(extractFileChanges("apply_patch", patch("*** Add File:   ")).state).toBe("unreadable");
	});
});

describe("caps", () => {
	const manyFiles = (n: number) =>
		patch(...Array.from({ length: n }, (_, i) => `*** Delete File: f${i}`));
	const hunks = (n: number) =>
		patch("*** Update File: a", ...Array.from({ length: n }, () => "@@\n+x"));

	test("files", () => {
		const at = recorded(extractFileChanges("patch", manyFiles(MAX_FILES)));
		expect([at.files.length, at.cut]).toEqual([MAX_FILES, false]);
		const past = recorded(extractFileChanges("patch", manyFiles(MAX_FILES + 1)));
		expect([past.files.length, past.cut]).toEqual([MAX_FILES, true]);
	});

	test("patch blocks", () => {
		const at = recorded(extractFileChanges("patch", hunks(MAX_BLOCKS)));
		expect([at.files[0]?.blocks.length, at.cut]).toEqual([MAX_BLOCKS, false]);
		const past = recorded(extractFileChanges("patch", hunks(MAX_BLOCKS + 1)));
		expect([past.files[0]?.blocks.length, past.cut]).toEqual([MAX_BLOCKS, true]);
	});

	test("MultiEdit blocks", () => {
		const multi = (n: number) =>
			recorded(
				extractFileChanges("multiedit", {
					file_path: "/m",
					edits: Array.from({ length: n }, () => pair),
				}),
			);
		expect([multi(MAX_BLOCKS).files[0]?.blocks.length, multi(MAX_BLOCKS).cut]).toEqual([
			MAX_BLOCKS,
			false,
		]);
		const past = multi(MAX_BLOCKS + 1);
		expect([past.files[0]?.blocks.length, past.cut]).toEqual([MAX_BLOCKS, true]);
	});
});

describe("states and flags", () => {
	test("too large, withheld, missing", () => {
		expect(extractFileChanges("edit", { raw: "{", truncated: true }).state).toBe("too_large");
		expect(extractFileChanges("edit", { _withheld: "[REDACTED:redaction_backlog]" }).state).toBe(
			"withheld",
		);
		expect(extractFileChanges("edit", "[REDACTED:redaction_error]").state).toBe("withheld");
		expect(extractFileChanges("edit", null).state).toBe("missing");
		expect(extractFileChanges("edit", undefined).state).toBe("missing");
	});

	test("masked and cut markers", () => {
		const read = (content: string) =>
			recorded(extractFileChanges("write", { file_path: "/a", content }));
		expect(read("plain")).toMatchObject({ cut: false, masked: false });
		expect(read("key=[REDACTED]")).toMatchObject({ cut: false, masked: true });
		expect(read("a [REDACTED:over_limit] b")).toMatchObject({ cut: true, masked: true });
		expect(read(`a${PLUGIN_TRUNCATION_TEXT}`)).toMatchObject({ cut: true });
		// A file that only quotes the marker is whole.
		expect(read(`a${PLUGIN_TRUNCATION_TEXT}\nmore`)).toMatchObject({ cut: false });
		const dropped = read(PLUGIN_OMITTED_TEXT);
		expect([dropped.cut, dropped.files[0]?.blocks]).toEqual([true, []]);
	});

	test("values the plugin dropped are never drawn as text", () => {
		const omitted = PLUGIN_OMITTED_TEXT;
		const got = recorded(
			extractFileChanges("multiedit", {
				file_path: omitted,
				edits: [omitted, { old_string: omitted, new_string: "b" }, pair],
			}),
		);
		expect([got.cut, got.files[0]?.path, got.files[0]?.blocks.length]).toEqual([true, null, 1]);
	});

	test("the truncation text is the plugin's", () => {
		const core = readFileSync(
			join(import.meta.dir, "../../../../scripts/opencode-plugin/core.js"),
			"utf8",
		);
		expect(core).toContain(`const TRUNCATED = ${JSON.stringify(PLUGIN_TRUNCATION_TEXT)};`);
		expect(core).toContain(`return ${JSON.stringify(PLUGIN_OMITTED_TEXT)};`);
	});

	test("hostile JSON never throws", () => {
		const hostile: unknown[] = [
			0,
			true,
			"",
			"x",
			[],
			[null],
			{},
			JSON.parse('{"__proto__": {"file_path": "/x", "content": "y"}}'),
			{ file_path: 7 },
			{ file_path: "/a", edits: "no" },
			{ file_path: "/a", edits: [] },
			{ file_path: "/a", edits: [7] },
			{ file_path: "/a", edits: [{ old_string: "x" }] },
			{ file_path: "/a", old_string: {} },
			{ file_path: "/a", content: [] },
			{ file_path: "", content: "x" },
			{ content: "x" },
			{ command: ["apply_patch"] },
			{ command: { toString: null } },
			"*** ".repeat(50_000),
			`*** Update File: ${" ".repeat(200_000)}x`,
		];
		for (const tool of EDIT_TOOL_NAMES) {
			for (const input of hostile) {
				expect(["recorded", "unreadable"]).toContain(extractFileChanges(tool, input).state);
			}
		}
	});
});

describe("a call that says what it did two ways", () => {
	const cases: [string, string, Record<string, unknown>][] = [
		[
			"edits and old/new strings",
			"multiedit",
			{
				file_path: "a",
				edits: [{ old_string: "a", new_string: "b" }],
				old_string: "c",
				new_string: "d",
			},
		],
		[
			"content and old/new strings",
			"write",
			{ file_path: "a", content: "x", old_string: "c", new_string: "d" },
		],
		[
			"content and edits",
			"edit",
			{ file_path: "a", content: "x", edits: [{ old_string: "a", new_string: "b" }] },
		],
		[
			"old/new strings and file_text",
			"edit",
			{ path: "a", old_str: "a", new_str: "b", file_text: "x" },
		],
		[
			"a notebook source and content",
			"notebookedit",
			{ notebook_path: "a", new_source: "x", content: "y" },
		],
	];
	for (const [name, tool, input] of cases) {
		test(`${name} is unreadable, not one of them picked`, () => {
			expect(extractFileChanges(tool, input)).toEqual({ state: "unreadable" });
		});
	}

	test("a null beside the real form is not a second form", () => {
		const got = extractFileChanges("write", {
			file_path: "a",
			content: "x",
			old_string: null,
			edits: null,
		});
		expect(got.state).toBe("recorded");
	});
});

describe("what happened to a notebook cell", () => {
	const read = (input: Record<string, unknown>) =>
		extractFileChanges("NotebookEdit", { notebook_path: "n.ipynb", ...input });
	const cell = (input: Record<string, unknown>) => {
		const got = read(input);
		return got.state === "recorded" ? [got.files[0]?.cell, got.files[0]?.blocks.length] : got.state;
	};

	test("is carried, and a deletion has no content", () => {
		expect(cell({ new_source: "x" })).toEqual(["replaced", 1]);
		expect(cell({ new_source: "x", edit_mode: "replace" })).toEqual(["replaced", 1]);
		expect(cell({ new_source: "x", edit_mode: "insert" })).toEqual(["added", 1]);
		expect(cell({ edit_mode: "delete" })).toEqual(["deleted", 0]);
		expect(cell({ new_source: "old text", edit_mode: "delete" })).toEqual(["deleted", 0]);
		expect(cell({ new_source: "x", edit_mode: "swap" })).toBe("unreadable");
	});
});
