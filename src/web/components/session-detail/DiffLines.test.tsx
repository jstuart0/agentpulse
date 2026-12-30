import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DiffLine } from "../../../shared/line-diff.js";
import { DiffLines, MAX_LINE_CHARS, lineEndingsDiffer } from "./DiffLines.js";

const add = (text: string): DiffLine => ({ kind: "add", text });
const remove = (text: string): DiffLine => ({ kind: "remove", text });
const context = (text: string): DiffLine => ({ kind: "context", text });
const render = (lines: DiffLine[], limit = 100) =>
	renderToStaticMarkup(<DiffLines lines={lines} limit={limit} />);

describe("DiffLines", () => {
	test("draws file text as text", () => {
		const html = render([add('<img src=x onerror="alert(1)">')]);
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img");
	});

	test("has both theme colours and no opacity", () => {
		const html = render([add("a"), remove("b")]);
		expect(html).toContain("text-emerald-700 dark:text-emerald-400");
		expect(html).toContain("text-red-700 dark:text-red-400");
		expect(html).not.toContain("opacity");
	});

	test("shows a sign on each changed line and says Added or Removed once per run", () => {
		const html = render([remove("a"), remove("b"), add("c"), context("d"), add("e")]);
		expect(html.match(/>-<\/span>/g)).toHaveLength(2);
		expect(html.match(/>\+<\/span>/g)).toHaveLength(2);
		expect(html.match(/>Removed <\/span>/g)).toHaveLength(1);
		expect(html.match(/>Added <\/span>/g)).toHaveLength(2);
	});

	test("draws no more than the limit", () => {
		const html = render([add("one"), add("two"), add("three")], 2);
		expect(html).toContain("two");
		expect(html).not.toContain("three");
	});

	test("cuts a very long line and says so", () => {
		expect(render([add("x".repeat(MAX_LINE_CHARS))])).not.toContain("line cut for display");
		const html = render([add(`${"x".repeat(MAX_LINE_CHARS)}TAIL`)]);
		expect(html).toContain("line cut for display");
		expect(html).not.toContain("TAIL");
		expect(html).toContain(
			'<span class="block text-muted-foreground italic">(line cut for display)',
		);
		const paired = render([add(`${"x".repeat(MAX_LINE_CHARS - 1)}\u{1F600}`)]);
		expect(paired).not.toContain("U+D83D");
	});

	test("marks hidden characters", () => {
		expect(render([add("a\u202Eb")])).toContain("a[U+202E]b");
	});

	test("says when line endings differ, and not for a last line without one", () => {
		expect(lineEndingsDiffer([context("a\r"), context("b")])).toBe(false);
		expect(lineEndingsDiffer([remove("a\r"), add("a")])).toBe(true);
		expect(lineEndingsDiffer([context("a\r"), context("b"), context("c")])).toBe(true);
		expect(lineEndingsDiffer([context("a"), context("b")])).toBe(false);
		expect(render([remove("a\r"), add("a")])).toContain("Line endings differ");
	});
});
