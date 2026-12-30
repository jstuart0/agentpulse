import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionEvent } from "../../../shared/types.js";
import { MAX_DIFF_INPUT_CHARS, ToolCallBlock } from "./ToolCallBlock.js";

const render = (toolName: string, toolInput: Record<string, unknown>) =>
	renderToStaticMarkup(
		<ToolCallBlock event={{ toolName, toolInput } as unknown as SessionEvent} />,
	);

const edit = (old_string: string, new_string: string) =>
	render("Edit", { file_path: "/x/a.ts", old_string, new_string });

describe("ToolCallBlock diffs", () => {
	test("an Edit that changes one middle line counts one each way", () => {
		const html = edit("a\nb\nc", "a\nB\nc");
		expect(html).toContain("Added 1 line, Removed 1 line");
	});

	test("a Write counts its lines as added and removes nothing", () => {
		const html = render("Write", { file_path: "/x/a.ts", content: "one\ntwo\n" });
		expect(html).toContain("Added 2 lines");
		expect(html).not.toContain("Removed");
	});

	test("shows 20 lines first and offers the rest", () => {
		const content = Array.from({ length: 25 }, (_, i) => `line-${i}.`).join("\n");
		const html = render("Write", { file_path: "/x/a.ts", content });
		expect(html).toContain("line-19.");
		expect(html).not.toContain("line-20.");
		expect(html).toContain("Show 5 more lines");
	});

	test("does not diff inputs over the limit", () => {
		const half = "x".repeat(MAX_DIFF_INPUT_CHARS / 2);
		expect(edit(half, half)).toContain("No changes");
		expect(edit(half, `${half}y`)).toContain("Too large to compare here");
	});

	test("says so when a diff wasn't exact", () => {
		const lines = (prefix: string) =>
			Array.from({ length: 700 }, (_, i) => `${prefix}${i}`).join("\n");
		expect(edit(lines("a"), lines("b"))).toContain("Too different to compare line by line");
		expect(edit("a", "b")).not.toContain("Too different");
	});

	test("inexact counts read as about", () => {
		const lines = (prefix: string) =>
			Array.from({ length: 700 }, (_, i) => `${prefix}${i}`).join("\n");
		const html = edit(lines("a"), lines("b"));
		expect(html).toContain("about +700 \u2212700");
		expect(html).not.toContain("Added 700");
	});

	test("says when only the final line break changed", () => {
		const html = edit("a", "a\n");
		expect(html).toContain("Only the final line break changed.");
		expect(html).not.toContain("No changes");
	});
});

describe("ToolCallBlock failed calls (Phase 2 review finding 5)", () => {
	const html = (eventType: string) =>
		renderToStaticMarkup(
			<ToolCallBlock
				event={
					{
						eventType,
						toolName: "Bash",
						toolInput: { command: "bun test" },
					} as unknown as SessionEvent
				}
			/>,
		);
	test("a failed Bash call has the red mark and says failed in words", () => {
		const failed = html("PostToolUseFailure");
		expect(failed).toContain("text-red-600");
		expect(failed).toContain(">failed<");
		expect(failed).not.toContain("⏺");
	});
	test("a call that worked keeps the ordinary bullet and no failed word", () => {
		const ok = html("PostToolUse");
		expect(ok).toContain("⏺");
		expect(ok).not.toContain(">failed<");
	});
});
