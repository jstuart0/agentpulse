import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { WORKSPACE_TAB_ORDER, resolveWorkspaceTab } from "../../lib/session-summary-core.js";
import { detailEdit, edit, indexPage, prompt, summary } from "../../test-utils/file-changes.js";
import { ChangesView, OpenFile } from "./SessionChangesTab.js";
import { COPY, type FileStatus, buildSections, fromPage } from "./file-changes-view.js";
import { type FileChangesActions, type FileChangesState, INITIAL_STATE } from "./useFileChanges.js";

const actions = {} as FileChangesActions;
const list = fromPage(
	indexPage(
		[prompt(1, "add <img src=x onerror=alert(1)>")],
		[edit(2, [summary("/repo/src/a.ts")])],
	),
);
const ready: FileChangesState = { ...INITIAL_STATE, phase: "ready", list };

const render = (state: Partial<FileChangesState> = {}, fork = false) =>
	renderToStaticMarkup(
		<ChangesView
			state={{ ...ready, ...state }}
			actions={actions}
			subject={{ agentType: "claude_code", managed: false, fork }}
			cwd="/repo"
			announce={() => {}}
		/>,
	);
const escaped = (text: string) => text.replaceAll("'", "&#x27;");

describe("ChangesView", () => {
	test("first load, and its failure with a way to retry; the caveat is there in both", () => {
		const loading = render({ phase: "loading", list: null });
		expect(loading).toContain(COPY.loading);
		expect(loading).toContain(escaped(COPY.caveat));
		const failed = render({ phase: "error", list: null });
		expect(failed).toContain(escaped(COPY.loadFailed));
		expect(failed).toContain(">Try again</button>");
		expect(failed).toContain(escaped(COPY.caveat));
	});

	test("a section has a heading, counts and a collapsed row named in words; text is escaped", () => {
		const html = render();
		expect(html).toMatch(/<h2[^>]*line-clamp-2/);
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		expect(html).not.toContain("<img");
		expect(html).toContain("1 file · +1 \u22121");
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain('aria-label="src/a.ts, 1 edit, 1 line added, 1 removed"');
		expect(html).toContain(escaped(COPY.end));
		expect(html).not.toContain(COPY.loadOlder);
	});

	test("paging: Load older, the further-back group and both empty states", () => {
		const older = render({ list: { prompts: [], edits: [edit(9)], nextBeforeId: 9 } });
		expect(older).toContain(COPY.furtherBack);
		expect(older).toContain(">Load older</button>");
		expect(render({ list: { prompts: [], edits: [edit(9)], nextBeforeId: null } })).toContain(
			COPY.beforeFirst,
		);
		expect(render({ list: { prompts: [], edits: [], nextBeforeId: 9 } })).toContain(
			COPY.noneLatest,
		);
		expect(render({ list: { prompts: [], edits: [], nextBeforeId: null } })).toContain(
			COPY.noneAtAll,
		);
	});

	test("a held page and a failed refresh keep the list", () => {
		const html = render({ held: true, refreshFailed: true });
		expect(html).toContain(">Show new changes</button>");
		expect(html).toContain(escaped(COPY.refreshFailed));
		expect(html).toContain("src/a.ts");
	});

	test("the notices sit below the scrolling list, in the flow, so they lie over nothing", () => {
		const html = render({ held: true, refreshFailed: true });
		expect(html).not.toContain("sticky");
		expect(html).not.toContain("absolute");
		expect(html).toMatch(
			/^<div class="flex h-full flex-col"><div class="min-h-0 flex-1 overflow-auto/,
		);
		const after = html.slice(html.indexOf(escaped(COPY.end)));
		expect(after).toContain(">Show new changes</button>");
		expect(after).toContain(escaped(COPY.refreshFailed));
	});

	test("Load older says so while it loads; the end of the record is a quiet line", () => {
		const list9 = { prompts: [], edits: [edit(9)], nextBeforeId: 9 };
		expect(render({ list: list9, older: "loading" })).toContain(">Loading older…</button>");
		expect(render()).toMatch(/<p[^>]*class="w-full text-muted-foreground text-xs"[^>]*>That/);
		expect(COPY.fork).toBe(
			"Edits in this continued session aren't shown here. If tool details are on, the session's owner can see them in the Activity tab's Progress view.",
		);
	});

	test("a file row is centred in its touch height", () => {
		expect(render()).toMatch(/<button[^>]*flex-col justify-center[^>]*>/);
	});

	test("a fork shows its explanation and nothing else", () => {
		const html = render({ phase: "loading", list: null }, true);
		expect(html).toContain(escaped(COPY.fork));
		expect(html).not.toContain(COPY.loading);
		expect(html).not.toContain(escaped(COPY.caveat));
	});
});

describe("OpenFile", () => {
	const row = buildSections(fromPage(indexPage([prompt(1)], [edit(2), edit(3)])))[0]?.files[0];
	const draw = (status: Partial<FileStatus>, details = new Map()) =>
		renderToStaticMarkup(
			<OpenFile
				row={row as never}
				details={details}
				status={{ loading: false, failed: false, more: 0, ...status }}
				onMore={() => {}}
				onRetry={() => {}}
			/>,
		);

	test("loading, failed, partial and gone", () => {
		expect(draw({ loading: true })).toContain(COPY.loading);
		const failed = draw({ failed: true });
		expect(failed).toContain(escaped(COPY.loadFailed));
		expect(failed).toContain(">Try again</button>");
		expect(draw({ more: 1 }, new Map([[2, detailEdit(2)]]))).toContain("Show 1 more edit");
		expect(draw({}, new Map([[2, "gone"]]))).toContain(COPY.gone);
	});

	test("more edits aren't offered while loaded lines are still hidden", () => {
		const long = Array.from({ length: 300 }, (_, i) => `${i}`).join("\n");
		const html = draw({ more: 1 }, new Map([[2, detailEdit(2, "", long)]]));
		expect(html).toContain(">Show more lines</button>");
		expect(html).not.toContain("more edit");
	});

	test("each loaded edit and line can be found, to be focused; a gap is not taken for its edit", () => {
		const html = draw({}, new Map([[3, detailEdit(3)]]));
		expect(html).toContain('data-edit="3"');
		expect(html).not.toContain('data-edit="2"');
		expect(html.match(/data-diff-line/g)).toHaveLength(2);
	});

	test("file text is drawn as text, 200 lines first", () => {
		const long = Array.from({ length: 300 }, (_, i) => `<b>${i}.`).join("\n");
		const html = draw({}, new Map([[2, detailEdit(2, "", long)]]));
		expect(html).toContain("&lt;b&gt;199.");
		expect(html).not.toContain("&lt;b&gt;200.");
		expect(html).not.toContain("<b>");
		expect(html).toContain(">Show more lines</button>");
	});
});

describe("the page's panels", () => {
	const page = readFileSync(join(import.meta.dir, "../../pages/SessionDetailPage.tsx"), "utf8");

	test("?tab=changes is the Changes tab", () => {
		expect(resolveWorkspaceTab("changes", "unavailable")).toEqual({
			kind: "tab",
			tab: "changes",
			fellBack: false,
		});
	});

	test("every tab has its own branch, so none can fall through to Launch", () => {
		for (const tab of WORKSPACE_TAB_ORDER) expect(page).toContain(`workspaceTab === "${tab}"`);
		expect(page).toContain("(workspaceTab satisfies never)");
	});
});
