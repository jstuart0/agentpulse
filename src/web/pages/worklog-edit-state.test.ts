import { afterEach, describe, expect, test } from "bun:test";
import {
	WORKLOG_EDIT_MAX_CHARS,
	type WorklogDayView,
	type WorklogVersionEntry,
} from "../../shared/analysis-worklog.js";
import { WORKLOG_EDIT, WORKLOG_REFUSAL_LABEL } from "../lib/analysis-copy.js";
import { ApiError } from "../lib/api.js";
import {
	type WorklogDraft,
	_resetWorklogDraftsForTests,
	changedDrafts,
	moveDraftTokens,
	readDraft,
	settleSavedDraft,
	writeDraft,
} from "../lib/worklog-draft.js";
import {
	asStored,
	createDayOrder,
	deleteDialogLines,
	editorCheck,
	helpLines,
	isInUse,
	isOwnSave,
	newerLine,
	removalVerdict,
	screenVersion,
	showVersions,
	staysInUseLine,
	versionName,
	versionRow,
	versionTime,
	writeFailureText,
} from "./worklog-edit-state.js";
import { daysWithDrafts } from "./worklog-view-state.js";

afterEach(_resetWorklogDraftsForTests);

const DATE = "2033-03-09";

const draft = (over: Partial<WorklogDraft> = {}): WorklogDraft => ({
	date: DATE,
	runId: "r1",
	editId: null,
	baseToken: null,
	text: "mine",
	original: "opened",
	removed: false,
	...over,
});

const entry = (
	runId: string,
	editId: string | null,
	over: Partial<WorklogVersionEntry> = {},
): WorklogVersionEntry => ({
	runId,
	editId,
	version: editId ? 1 : null,
	createdAt: "2033-03-10T01:00:00.000Z",
	inUse: false,
	removed: false,
	...over,
});

const view = (over: Partial<WorklogDayView> = {}): WorklogDayView => ({
	date: DATE,
	timezone: "UTC",
	state: "log",
	run: { kind: "run", id: "r1" } as WorklogDayView["run"],
	markdown: "# Work log\\- escaped",
	overCap: [],
	mayHaveMore: false,
	latest: null,
	manualUsed: 0,
	manualLimit: 5,
	choiceToken: null,
	canEdit: true,
	edit: null,
	draftText: "plain draft",
	newer: null,
	versions: [entry("r1", null, { inUse: true })],
	...over,
});

const saved = { id: "e1", version: 1, text: "my words", savedAt: "2033-03-10T02:00:00.000Z" };

describe("the editor's Save", () => {
	test("unchanged and blank text can't be saved, and say why", () => {
		expect(editorCheck(draft({ text: "opened" }), false)).toMatchObject({
			canSave: false,
			reason: WORKLOG_EDIT.unchanged,
		});
		expect(editorCheck(draft({ text: "  \n" }), false)).toMatchObject({
			canSave: false,
			reason: WORKLOG_EDIT.blank,
		});
		expect(editorCheck(draft(), false)).toMatchObject({ canSave: true, reason: null });
	});

	test("the count shows only near the cap; over it Save is refused", () => {
		expect(editorCheck(draft({ text: "a".repeat(100) }), false).count).toBeNull();
		expect(
			editorCheck(draft({ text: "a".repeat(WORKLOG_EDIT_MAX_CHARS - 1) }), false),
		).toMatchObject({ canSave: true, count: "63,999 of 64,000 characters" });
		expect(
			editorCheck(draft({ text: "a".repeat(WORKLOG_EDIT_MAX_CHARS + 1) }), false),
		).toMatchObject({ canSave: false, reason: WORKLOG_REFUSAL_LABEL.worklog_text_too_long });
	});

	test("nothing is saved while saving or after the log was removed", () => {
		expect(editorCheck(draft(), true).canSave).toBe(false);
		expect(editorCheck(draft({ removed: true }), false).canSave).toBe(false);
	});

	test("help: the admin line only in team mode, the links line only for a generated log", () => {
		expect(helpLines(false, false)).toEqual([WORKLOG_EDIT.help, WORKLOG_EDIT.helpPasted]);
		expect(helpLines(true, true)).toEqual([
			WORKLOG_EDIT.help,
			WORKLOG_EDIT.helpAdmin,
			WORKLOG_EDIT.helpPasted,
			WORKLOG_EDIT.helpBroken,
		]);
	});

	test("a failed write never shows the server's code", () => {
		expect(writeFailureText(new ApiError(500, "x", { error: "worklog_write_failed" }), "f")).toBe(
			"f",
		);
		expect(writeFailureText(new TypeError("offline"), "f")).toBe("f");
		expect(writeFailureText(new ApiError(413, "x", { error: "payload_too_large" }), "f")).toBe(
			WORKLOG_REFUSAL_LABEL.worklog_text_too_long,
		);
		expect(writeFailureText(new ApiError(429, "x", { error: "rate_limited" }), "f")).toBe(
			WORKLOG_REFUSAL_LABEL.rate_limited,
		);
	});
});

describe("a conflict that is our own write", () => {
	const inUse = (text: string, runId = "r1") =>
		view({
			choiceToken: "t",
			edit: { ...saved, text },
			versions: [entry(runId, "e1", { inUse: true })],
		});

	test("the version in use is this log's edit with this text", () => {
		expect(isOwnSave(inUse("mine"), draft())).toBe(true);
		expect(isOwnSave(inUse("theirs"), draft())).toBe(false);
		expect(isOwnSave(inUse("mine", "r2"), draft())).toBe(false);
		expect(isOwnSave(view(), draft())).toBe(false);
	});

	test("compares the text as the server stores it", () => {
		expect(asStored("a\r\nb\u0000c\uD800")).toBe("a\nb␀c�");
		expect(isOwnSave(inUse("a␀\n"), draft({ text: "a\u0000\r\n" }))).toBe(true);
	});

	test("a choice is done when the version chosen is the one in use", () => {
		expect(isInUse(inUse("x"), "r1", "e1")).toBe(true);
		expect(isInUse(inUse("x"), "r1", null)).toBe(false);
		expect(isInUse(view(), "r1", null)).toBe(false);
	});
});

describe("unsaved text", () => {
	test("two logs of one date keep their own drafts", () => {
		writeDraft("u:a", draft({ runId: "r1", text: "one" }));
		writeDraft("u:a", draft({ runId: "r2", text: "two" }));
		expect(readDraft("u:a", DATE, "r1")?.text).toBe("one");
		expect(readDraft("u:a", DATE, "r2")?.text).toBe("two");
		expect(changedDrafts("u:b")).toEqual([]);
		expect(changedDrafts("u:a", "2033-03-08")).toEqual([]);
	});

	test("an unchanged draft is not unsaved text", () => {
		writeDraft("anon", draft({ text: "opened" }));
		expect(changedDrafts("anon")).toEqual([]);
	});

	test("this tab's own write moves the other drafts of the day that held the replaced token", () => {
		writeDraft("anon", draft({ runId: "r1", baseToken: "t1" }));
		writeDraft("anon", draft({ runId: "r2", baseToken: "old" }));
		moveDraftTokens("anon", DATE, "t1", "t2");
		expect(readDraft("anon", DATE, "r1")?.baseToken).toBe("t2");
		expect(readDraft("anon", DATE, "r2")?.baseToken).toBe("old");
	});

	test("a landed save drops the draft, unless more was typed since", () => {
		writeDraft("anon", draft());
		settleSavedDraft("anon", DATE, "r1", "mine", "t2");
		expect(readDraft("anon", DATE, "r1")).toBeNull();
		writeDraft("anon", draft({ text: "mine and more" }));
		settleSavedDraft("anon", DATE, "r1", "mine", "t2");
		expect(readDraft("anon", DATE, "r1")).toMatchObject({ original: "mine", baseToken: "t2" });
	});

	test("removal: unchanged text goes, changed text stays and can only be copied", () => {
		const removed = view({ versions: [entry("r1", null, { removed: true })] });
		const unlisted = view({ state: "none", versions: [] });
		expect(removalVerdict(draft(), view())).toBe("keep");
		expect(removalVerdict(draft(), removed)).toBe("block");
		expect(removalVerdict(draft(), unlisted)).toBe("block");
		expect(removalVerdict(draft({ text: "opened" }), removed)).toBe("drop");
		// Another day's answer says nothing about this draft, and neither does an older server.
		expect(removalVerdict(draft(), { ...removed, date: "2033-03-08" })).toBe("keep");
		expect(removalVerdict(draft(), { ...removed, versions: undefined })).toBe("keep");
	});

	test("a day with a draft stays listed", () => {
		expect(daysWithDrafts([], [DATE]).map((d) => [d.date, d.state])).toEqual([[DATE, "none"]]);
	});
});

describe("the version on screen", () => {
	test("a generated log copies the plain draft and downloads the markdown", () => {
		expect(screenVersion(view(), null)).toMatchObject({
			editId: null,
			copyText: "plain draft",
			downloadText: "# Work log\\- escaped",
			editorText: "plain draft",
		});
	});

	test("an edit copies, downloads and edits its exact text", () => {
		expect(screenVersion(view({ edit: saved, draftText: saved.text }), null)).toMatchObject({
			editId: "e1",
			copyText: "my words",
			downloadText: "my words",
			editorText: "my words",
		});
	});

	test("an opened version wins over the one in use; a tombstone has none", () => {
		const opened = {
			date: DATE,
			run: { kind: "run", id: "r0" },
			markdown: "old md",
			edit: null,
			draftText: "old plain",
			canEdit: true,
			choiceToken: null,
		} as unknown as Parameters<typeof screenVersion>[1];
		expect(screenVersion(view(), opened)).toMatchObject({ runId: "r0", copyText: "old plain" });
		expect(screenVersion(view({ state: "tombstone", markdown: null }), null)).toBeNull();
	});

	test("the list is offered when it holds something else to see", () => {
		expect(showVersions(view())).toBe(false);
		expect(showVersions(view({ versions: [entry("r1", null)] }))).toBe(true);
		expect(showVersions(view({ versions: [entry("r1", null), entry("r1", "e1")] }))).toBe(true);
		expect(
			showVersions(
				view({ state: "tombstone", versions: [entry("r1", null, { removed: true, inUse: true })] }),
			),
		).toBe(false);
	});

	test("the newer-log line", () => {
		const newer = { runId: "r2", createdAt: "x", removed: false };
		expect(newerLine(view())).toBeNull();
		expect(newerLine(view({ newer }))).toMatchObject({ text: WORKLOG_EDIT.newer, choose: false });
		expect(newerLine(view({ newer, state: "tombstone" }))).toMatchObject({
			text: WORKLOG_EDIT.newReady,
			choose: true,
		});
		expect(newerLine(view({ newer: { ...newer, removed: true } }))).toEqual({
			text: WORKLOG_EDIT.newerGone,
			runId: null,
			choose: false,
		});
	});

	test("with two logs on a day, an edit names the log it came from", () => {
		const made = new Date(2033, 2, 10, 23, 14).toISOString();
		const at = new Date(2033, 2, 10, 23, 20).toISOString();
		const edit = entry("r1", "e1", { createdAt: at });
		const one = [entry("r1", null, { createdAt: made }), edit];
		const two = [...one, entry("r2", null)];
		expect(versionRow(one, edit)).toEqual({
			name: WORKLOG_EDIT.editedByYou(1),
			when: versionTime(at),
		});
		const row = versionRow(two, edit);
		expect(row.name).toBe(`Edited by you, edit 1 of the log made ${versionTime(made)}`);
		// Saved the day the log was made: the time alone tells them apart.
		expect(row.when).toStartWith("saved ");
		expect(row.when).not.toContain("2033");
		const later = entry("r1", "e1", { createdAt: new Date(2033, 2, 12, 8, 0).toISOString() });
		expect(versionRow(two, later).when).toContain("2033");

		expect(versionName(one, "r1", "e1")).toBe(`Edit 1, saved ${versionTime(at)}`);
		expect(versionName(two, "r1", "e1")).toBe(
			`Edit 1 of the log made ${versionTime(made)}, saved ${versionTime(at)}`,
		);
		expect(versionName(one, "r1", null)).toBe(`Generated log, made ${versionTime(made)}`);
		expect(versionName(one, "gone", null)).toBeNull();
	});

	test("an open version hides the newer-log line, but not the offer on a hidden day", () => {
		const newer = { runId: "r2", createdAt: "x", removed: false };
		expect(newerLine(view({ newer }), true)).toBeNull();
		expect(newerLine(view({ newer, state: "tombstone" }), true)).toMatchObject({ choose: true });
		expect(WORKLOG_EDIT.newReady).toBe("A new log is ready.");
	});

	test("the delete dialog names the edit", () => {
		expect(deleteDialogLines(false, false, "Edit 2, saved today")).toEqual([
			"Edit 2, saved today.",
			WORKLOG_EDIT.deleteBody,
		]);
	});

	test("the delete dialog's words", () => {
		expect(deleteDialogLines(true, false)).toEqual([
			WORKLOG_EDIT.deleteInUse,
			WORKLOG_EDIT.deleteBody,
		]);
		expect(deleteDialogLines(false, true)).toEqual([
			WORKLOG_EDIT.deleteBody,
			WORKLOG_EDIT.deleteDraft,
		]);
	});
});

describe("overlapping answers", () => {
	test("a poll begun before a write or a date change is dropped", () => {
		const order = createDayOrder();
		const poll = order.begin(DATE);
		order.markApplied();
		expect(poll.claim(DATE)).toBe(false);
		expect(poll.peek(DATE)).toBe(false);
		expect(order.begin(DATE).claim(DATE)).toBe(true);
	});

	test("an answer for another date never applies", () => {
		const order = createDayOrder();
		expect(order.begin(DATE).claim("2033-03-08")).toBe(false);
	});

	test("an older answer landing after a newer one is dropped", () => {
		const order = createDayOrder();
		const first = order.begin(DATE);
		const second = order.begin(DATE);
		expect(second.claim(DATE)).toBe(true);
		expect(first.claim(DATE)).toBe(false);
	});
});

describe("what stays in use while a new log is written", () => {
	const view = (edit: unknown) => ({ choiceToken: "t1", edit }) as unknown as WorklogDayView;

	test("an edit is the person's version; the generated log is the one they chose", () => {
		expect(staysInUseLine(view({ id: "e1" }))).toBe(
			"Your version stays in use. The new log is added to Versions.",
		);
		expect(staysInUseLine(view(null))).toBe(
			"The version you chose stays in use. The new log is added to Versions.",
		);
	});

	test("nothing before anyone has chosen", () => {
		expect(
			staysInUseLine({ choiceToken: null, edit: null } as unknown as WorklogDayView),
		).toBeNull();
	});
});
