/**
 * What the work log's editor and version list render (AGEN-166), as static markup. The logic behind them is
 * tested in `pages/worklog-edit-state.test.ts` and `hooks/useWorklogDay.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorklogVersionEntry } from "../../../shared/analysis-worklog.js";
import { WORKLOG, WORKLOG_EDIT } from "../../lib/analysis-copy.js";
import type { WorklogDraft } from "../../lib/worklog-draft.js";
import { editorCheck } from "../../pages/worklog-edit-state.js";
import { WorklogEditor } from "./WorklogEditor.js";
import { WorklogVersions } from "./WorklogVersions.js";

const nothing = () => {};
const draft = (over: Partial<WorklogDraft> = {}): WorklogDraft => ({
	date: "2033-03-09",
	runId: "r1",
	editId: null,
	baseToken: null,
	text: "mine",
	original: "opened",
	removed: false,
	...over,
});

type Props = Parameters<typeof WorklogEditor>[0];
const editor = (over: Partial<Props> = {}) => {
	const shown = over.draft ?? draft();
	return renderToStaticMarkup(
		createElement(WorklogEditor, {
			draft: shown,
			check: editorCheck(shown, false),
			team: false,
			saving: false,
			saveError: null,
			conflict: null,
			announce: nothing,
			onType: nothing,
			onSave: nothing,
			onCancel: nothing,
			onSaveMine: nothing,
			onShowOther: nothing,
			onDiscardMine: nothing,
			onCloseRemoved: nothing,
			...over,
		}),
	);
};

/** The opening tag of the button reading `label`, or null when there is none. */
const button = (html: string, label: string): string | null =>
	html.match(new RegExp(`<button([^>]*)>${label}</button>`))?.[1] ?? null;

const conflict = { token: "t", otherText: "theirs", showOther: false };

describe("the editor in a conflict", () => {
	test("has no Cancel, and saving mine is the primary button", () => {
		const html = editor({ conflict });
		expect(button(html, WORKLOG_EDIT.cancel)).toBeNull();
		expect(button(html, WORKLOG_EDIT.saveMine)).toContain("bg-primary");
		expect(button(html, WORKLOG_EDIT.discardMine)).not.toBeNull();
		expect(button(editor(), WORKLOG_EDIT.cancel)).not.toBeNull();
	});

	test("the button that shows the other version hides it once it is open", () => {
		expect(button(editor({ conflict }), WORKLOG_EDIT.showOther)).not.toBeNull();
		const html = editor({ conflict: { ...conflict, showOther: true } });
		expect(button(html, WORKLOG_EDIT.showOther)).toBeNull();
		expect(button(html, "Hide the other version")).toContain('aria-expanded="true"');
		// A global rule makes every `pre` monospace.
		expect(html).toContain("theirs");
		expect(html).not.toContain("<pre");
	});
});

describe("a removed log's draft", () => {
	test("drops the help text and makes Copy the primary button", () => {
		const html = editor({ draft: draft({ removed: true }) });
		expect(html).not.toContain("Nothing is saved until you press Save.");
		expect(html).not.toContain("wl-editor-help");
		expect(button(html, WORKLOG.copyButton)).toContain("bg-primary");
		expect(editor()).toContain("Nothing is saved until you press Save.");
	});
});

describe("the editor's footer", () => {
	test("puts its two buttons side by side on a phone", () => {
		const html = editor();
		expect(html).not.toContain("flex-col");
		expect(html).toContain("[&amp;&gt;button]:flex-1");
	});
});

describe("the version list", () => {
	test("names each edit's log when the day has two", () => {
		const entry = (runId: string, editId: string | null): WorklogVersionEntry => ({
			runId,
			editId,
			version: editId ? 1 : null,
			createdAt: "2033-03-10T01:00:00.000Z",
			inUse: false,
			removed: false,
		});
		const list = (versions: WorklogVersionEntry[]) =>
			renderToStaticMarkup(
				createElement(WorklogVersions, { versions, openedKey: null, onOpen: nothing }),
			);
		const one = [entry("r1", null), entry("r1", "e1")];
		expect(list(one)).not.toContain("of the log made");
		expect(list([...one, entry("r2", null)])).toContain("edit 1 of the log made");
	});
});

describe("the day view", () => {
	const source = readFileSync(join(import.meta.dir, "WorklogDay.tsx"), "utf8");

	test("shows saved text outside `pre`, which a global rule makes monospace", () => {
		expect(source).not.toContain("<pre");
	});

	test("the discard dialog offers to keep the text", () => {
		expect(source).toContain("cancelLabel={WORKLOG_EDIT.keepText}");
		expect(WORKLOG_EDIT.keepText).toBe("Keep my text");
	});
});
