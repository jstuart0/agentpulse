import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type {
	WorklogDayView,
	WorklogVersionEntry,
	WorklogVersionView,
} from "../../shared/analysis-worklog.js";
import { analysisApi } from "../lib/analysis-api.js";
import { WORKLOG_EDIT } from "../lib/analysis-copy.js";
import { ApiError } from "../lib/api.js";
import { _resetWorklogDraftsForTests, readDraft, writeDraft } from "../lib/worklog-draft.js";
import {
	deferred,
	fireVisibilityChange,
	flush,
	installDomStubs,
	removeDomStubs,
	renderHook,
	setDocumentHidden,
} from "../test-utils/render-hook.js";
import {
	type UseWorklogDayOptions,
	WORKLOG_REREAD_MS,
	type WorklogDayModel,
	useWorklogDay,
} from "./useWorklogDay.js";

const DATE = "2033-03-09";
const TAG = "anon";

const original = { ...analysisApi };
beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());

let current: WorklogDayView;
let said: string[];

const entry = (runId: string, editId: string | null, inUse: boolean): WorklogVersionEntry => ({
	runId,
	editId,
	version: editId ? 1 : null,
	createdAt: "2033-03-10T01:00:00.000Z",
	inUse,
	removed: false,
});

/** The day showing run `runId`'s generated log. */
const generated = (over: Partial<WorklogDayView> = {}, runId = "r1"): WorklogDayView => ({
	date: DATE,
	timezone: "UTC",
	state: "log",
	run: { kind: "run", id: runId } as WorklogDayView["run"],
	markdown: "md",
	overCap: [],
	mayHaveMore: false,
	latest: null,
	manualUsed: 0,
	manualLimit: 5,
	choiceToken: null,
	canEdit: true,
	edit: null,
	draftText: "generated text",
	newer: null,
	versions: [entry(runId, null, true)],
	...over,
});

const edited = (text: string, token: string, runId = "r1"): WorklogDayView =>
	generated(
		{
			choiceToken: token,
			edit: { id: "e1", version: 1, text, savedAt: "2033-03-10T02:00:00.000Z" },
			draftText: text,
			versions: [entry(runId, null, false), entry(runId, "e1", true)],
		},
		runId,
	);

/** A write's answer: the day, and the token the write left. */
const wrote = (view: WorklogDayView, writtenToken: string | null = view.choiceToken ?? null) => ({
	...view,
	writtenToken,
});

const refused = (status: number, error: string) => () =>
	Promise.reject(new ApiError(status, error, { error }));

beforeEach(() => {
	current = generated();
	said = [];
	analysisApi.getWorklogDay = async () => current;
});
const mounted: Array<{ unmount(): Promise<void> }> = [];
afterEach(async () => {
	for (const hook of mounted.splice(0)) await hook.unmount();
	Object.assign(analysisApi, original);
	_resetWorklogDraftsForTests();
});

const announce = (message: string) => said.push(message);
const onDaysChanged = () => {};

async function mount(over: Partial<UseWorklogDayOptions> = {}) {
	const hook = renderHook<UseWorklogDayOptions, WorklogDayModel>(useWorklogDay, {
		date: DATE,
		tag: TAG,
		announce,
		onDaysChanged,
		...over,
	});
	mounted.push(hook);
	await hook.render(hook.initial);
	await flush();
	const day = () => hook.current.value as WorklogDayModel;
	const run = async (fn: (day: WorklogDayModel) => unknown) => {
		await act(async () => {
			await fn(day());
		});
		await flush();
	};
	return { day, run, hook };
}

async function editing(text: string) {
	const m = await mount();
	await m.run((d) => d.startEdit());
	await m.run((d) => d.type(text));
	return m;
}

describe("saving", () => {
	test("sends the token the editor opened with, then shows the edit and drops the draft", async () => {
		const sent: unknown[] = [];
		analysisApi.saveWorklogEdit = async (_date, body) => {
			sent.push(body);
			return wrote(edited(body.text, "t1"));
		};
		const m = await editing("mine");
		await m.run((d) => d.save());
		expect(sent).toEqual([{ runId: "r1", baseToken: null, text: "mine" }]);
		expect(m.day().draft).toBeNull();
		expect(m.day().view?.edit?.text).toBe("mine");
		expect(readDraft(TAG, DATE, "r1")).toBeNull();
		expect(said).toContain(WORKLOG_EDIT.saved);
	});

	test("a read begun before the save and answered after it does not put the old version back", async () => {
		const m = await editing("mine");
		const late = deferred<WorklogDayView>();
		analysisApi.getWorklogDay = () => late.promise;
		await m.run((d) => {
			void d.reload();
		});
		analysisApi.saveWorklogEdit = async () => wrote(edited("mine", "t1"));
		await m.run((d) => d.save());
		late.resolve(generated());
		await flush();
		await m.run(() => {});
		expect(m.day().view?.edit?.text).toBe("mine");
		expect(m.day().view?.choiceToken).toBe("t1");
	});

	test("a failed write keeps the text and allows a retry", async () => {
		const m = await editing("mine");
		analysisApi.saveWorklogEdit = refused(500, "worklog_write_failed");
		await m.run((d) => d.save());
		expect(m.day().saveError).toBe(WORKLOG_EDIT.saveFailed);
		expect(m.day().draft?.text).toBe("mine");
		analysisApi.saveWorklogEdit = async () => wrote(edited("mine", "t1"));
		await m.run((d) => d.save());
		expect(m.day().draft).toBeNull();
	});

	test("a conflict whose version in use is our own text counts as saved", async () => {
		const m = await editing("mine");
		// The first answer was lost after the server committed.
		current = edited("mine", "t1");
		analysisApi.saveWorklogEdit = refused(409, "worklog_version_conflict");
		await m.run((d) => d.save());
		expect(m.day().conflict).toBeNull();
		expect(m.day().draft).toBeNull();
		expect(said).toContain(WORKLOG_EDIT.saved);
	});

	test("a real conflict keeps the text; saving mine resends over the fresh token", async () => {
		const m = await editing("mine");
		current = edited("theirs", "t9");
		analysisApi.saveWorklogEdit = refused(409, "worklog_version_conflict");
		await m.run((d) => d.save());
		expect(m.day().conflict).toMatchObject({ token: "t9", otherText: "theirs" });
		expect(m.day().draft?.text).toBe("mine");
		const sent: unknown[] = [];
		analysisApi.saveWorklogEdit = async (_date, body) => {
			sent.push(body.baseToken);
			return wrote(edited(body.text, "t10"));
		};
		await m.run((d) => d.saveMine());
		expect(sent).toEqual(["t9"]);
		expect(m.day().draft).toBeNull();
	});

	test("two logs of one date: saving one doesn't make the other conflict", async () => {
		const both = [entry("r2", null, true), entry("r1", null, false)];
		current = generated({ versions: both }, "r2");
		// Leave r2's text unsaved and open r1.
		const m = await editing("for r2");
		await m.hook.unmount();
		current = generated({ versions: both.map((v) => ({ ...v, inUse: v.runId === "r1" })) });
		const n = await editing("for r1");
		const sent: Array<string | null> = [];
		analysisApi.saveWorklogEdit = async (_date, body) => {
			sent.push(body.baseToken);
			const token = `t${sent.length}`;
			current = edited(body.text, token, body.runId);
			current.versions = [
				...(current.versions ?? []),
				entry(body.runId === "r1" ? "r2" : "r1", null, false),
			];
			return wrote(current);
		};
		await n.run((d) => d.save());
		expect(readDraft(TAG, DATE, "r2")?.baseToken).toBe("t1");
		await n.run((d) => d.continueDraft("r2"));
		await n.run((d) => d.save());
		expect(sent).toEqual([null, "t1"]);
	});
});

describe("removal", () => {
	const gone = () => generated({ state: "none", run: null, markdown: null, versions: [] });

	test("an unchanged editor closes with its log", async () => {
		const m = await mount();
		await m.run((d) => d.startEdit());
		current = gone();
		await m.run((d) => d.reload());
		expect(m.day().draft).toBeNull();
		expect(readDraft(TAG, DATE, "r1")).toBeNull();
	});

	test("changed text stays, can't be saved, and closing it asks first", async () => {
		const m = await editing("mine");
		current = gone();
		await m.run((d) => d.reload());
		expect(m.day().draft).toMatchObject({ text: "mine", removed: true });
		let saves = 0;
		analysisApi.saveWorklogEdit = async () => {
			saves++;
			return wrote(gone());
		};
		await m.run((d) => d.save());
		expect(saves).toBe(0);
		await m.run((d) => d.closeRemoved());
		expect(m.day().discardAsk).toEqual({ kind: "removed", runId: "r1" });
		expect(m.day().draft?.text).toBe("mine");
		await m.run((d) => d.confirmDiscard());
		expect(m.day().draft).toBeNull();
	});

	test("a save refused as gone blocks the draft", async () => {
		const m = await editing("mine");
		analysisApi.saveWorklogEdit = refused(409, "worklog_version_gone");
		current = generated({ state: "tombstone", markdown: null });
		await m.run((d) => d.save());
		expect(m.day().draft?.removed).toBe(true);
	});

	test("a draft whose log is removed while the page is away is found on the next visit", async () => {
		const m = await editing("mine");
		await m.hook.unmount();
		current = gone();
		const n = await mount();
		expect(n.day().draft).toBeNull();
		expect(n.day().drafts).toMatchObject([{ text: "mine", removed: true }]);
	});
});

describe("another version of a log with unsaved text", () => {
	test("Edit offers to continue or replace, and replacing asks first", async () => {
		current = edited("saved text", "t1");
		const m = await editing("mine");
		await m.hook.unmount();
		const n = await mount();
		await n.run((d) => d.startEdit());
		expect(n.day().offer).toBe("r1");
		expect(n.day().draft).toBeNull();
		await n.run((d) => d.replaceDraft());
		expect(readDraft(TAG, DATE, "r1")?.text).toBe("mine");
		await n.run((d) => d.confirmDiscard());
		expect(n.day().draft?.text).toBe("saved text");
	});
});

describe("deleting an edit", () => {
	beforeEach(() => {
		current = edited("saved text", "t1");
	});

	async function asked() {
		const m = await mount();
		await m.run((d) => d.askDelete());
		return m;
	}

	test("sends the token the dialog opened with and says the generated log is in use", async () => {
		const sent: unknown[] = [];
		analysisApi.deleteWorklogEdit = async (...args) => {
			sent.push(args);
			return wrote(generated({ choiceToken: "t2" }));
		};
		const m = await asked();
		expect(m.day().deleteAsk?.inUse).toBe(true);
		await m.run((d) => d.confirmDelete());
		expect(sent).toEqual([[DATE, "e1", "t1"]]);
		expect(m.day().deleteAsk).toBeNull();
		expect(said).toContain(WORKLOG_EDIT.deletedInUse);
	});

	for (const [status, code, message] of [
		[404, "worklog_version_not_found", WORKLOG_EDIT.alreadyGone],
		[409, "worklog_version_conflict", WORKLOG_EDIT.changed],
	] as const) {
		test(`${status}: closes, rereads and says why`, async () => {
			analysisApi.deleteWorklogEdit = refused(status, code);
			const m = await asked();
			await m.run((d) => d.confirmDelete());
			expect(m.day().deleteAsk).toBeNull();
			expect(m.day().notice).toBe(message);
		});
	}

	test("any other failure stays in the dialog", async () => {
		analysisApi.deleteWorklogEdit = refused(500, "worklog_write_failed");
		const m = await asked();
		await m.run((d) => d.confirmDelete());
		expect(m.day().deleteAsk).toMatchObject({ busy: false, error: WORKLOG_EDIT.writeFailed });
	});
});

describe("choosing", () => {
	test("a conflict where the version is already in use counts as done", async () => {
		const m = await mount();
		current = generated({ choiceToken: "t5" });
		analysisApi.chooseWorklogVersion = refused(409, "worklog_version_conflict");
		await m.run((d) => d.choose("r1", null));
		expect(m.day().notice).toBeNull();
		expect(said).toContain(WORKLOG_EDIT.used);
	});
});

describe("the newer log", () => {
	test("is announced once when it appears, not on the first read", async () => {
		const m = await mount();
		current = generated({
			choiceToken: "t",
			newer: { runId: "r2", createdAt: "x", removed: false },
		});
		await m.run((d) => d.reload());
		await m.run((d) => d.reload());
		expect(said).toEqual([WORKLOG_EDIT.newer]);
	});
});

describe("what a write says on screen", () => {
	test("save, choose and delete each leave their line until the next action", async () => {
		const { day: model } = await mount();
		const step = async (next: WorklogDayView, run: () => unknown) => {
			current = next;
			await act(async () => {
				await run();
			});
			await flush();
		};
		expect(model().confirmation).toBeNull();

		await step(generated(), () => model().startEdit());
		await act(async () => model().type("mine"));
		analysisApi.saveWorklogEdit = async () => wrote(edited("mine", "t1"));
		await step(edited("mine", "t1"), () => model().save());
		expect(model().confirmation).toBe(WORKLOG_EDIT.saved);
		expect(said.filter((s) => s === WORKLOG_EDIT.saved)).toHaveLength(1);
		await step(edited("mine", "t1"), () => model().askDelete());
		expect(model().confirmation).toBeNull();

		const back = generated({ choiceToken: "t2" });
		analysisApi.deleteWorklogEdit = async () => wrote(back);
		await step(back, () => model().confirmDelete());
		expect(model().confirmation).toBe(WORKLOG_EDIT.deletedInUse);

		const chosen = edited("mine", "t3");
		analysisApi.chooseWorklogVersion = async () => wrote(chosen);
		await step(chosen, () => model().choose("r1", "e1"));
		expect(model().confirmation).toBe(WORKLOG_EDIT.used);
		// Another tab moved on: the line no longer describes what is shown.
		await step(generated({ choiceToken: "t4" }), () => model().reload());
		expect(model().confirmation).toBeNull();
	});
});

describe("drafts follow the token the write itself left", () => {
	/** Unsaved text on r2 and r1, both opened before anyone chose. */
	async function twoDrafts() {
		writeDraft(TAG, {
			date: DATE,
			runId: "r2",
			editId: null,
			baseToken: null,
			text: "other draft",
			original: "",
			removed: false,
		});
		return editing("mine");
	}

	test("a save: another tab's later choice in the answer is never adopted", async () => {
		const m = await twoDrafts();
		analysisApi.saveWorklogEdit = async () => wrote(edited("theirs", "t2"), "t1");
		await m.run((d) => d.save());
		expect(readDraft(TAG, DATE, "r2")?.baseToken).toBe("t1");
		expect(m.day().confirmation).toBeNull();
	});

	test("a choice: the same", async () => {
		const m = await twoDrafts();
		analysisApi.chooseWorklogVersion = async () => wrote(edited("theirs", "t2"), "t1");
		await m.run((d) => d.choose("r1", "e1"));
		expect(readDraft(TAG, DATE, "r2")?.baseToken).toBe("t1");
	});

	test("a delete that wrote no token moves nothing", async () => {
		current = edited("mine", "t1");
		const m = await mount();
		writeDraft(TAG, {
			date: DATE,
			runId: "r2",
			editId: null,
			baseToken: null,
			text: "other draft",
			original: "",
			removed: false,
		});
		await m.run((d) => d.askDelete());
		analysisApi.deleteWorklogEdit = async () => wrote(generated({ choiceToken: "t9" }), null);
		await m.run((d) => d.confirmDelete());
		expect(readDraft(TAG, DATE, "r2")?.baseToken).toBeNull();
	});
});

describe("an open day is read again", () => {
	const removedDay = () =>
		generated({
			state: "tombstone",
			markdown: null,
			draftText: null,
			canEdit: false,
			versions: [{ ...entry("r1", null, true), removed: true }],
		});
	const regainFocus = async () => {
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
		});
		await flush();
	};

	test("on focus: a removed log goes, and an unchanged editor closes", async () => {
		const m = await mount();
		await m.run((d) => d.startEdit());
		current = removedDay();
		await regainFocus();
		expect(m.day().view?.state).toBe("tombstone");
		expect(m.day().shown).toBeNull();
		expect(m.day().draft).toBeNull();
	});

	test("on becoming visible: changed text stays, and can't be saved", async () => {
		const m = await editing("mine");
		current = removedDay();
		await act(async () => fireVisibilityChange(false));
		await flush();
		expect(m.day().draft).toMatchObject({ text: "mine", removed: true, baseToken: null });
		let saves = 0;
		analysisApi.saveWorklogEdit = async () => {
			saves++;
			return wrote(edited("mine", "t1"));
		};
		await m.run((d) => d.save());
		expect(saves).toBe(0);
	});

	test("every so often while visible, and not while hidden", async () => {
		let reads = 0;
		analysisApi.getWorklogDay = async () => {
			reads++;
			return current;
		};
		await mount({ rereadMs: 20 });
		setDocumentHidden(true);
		await flush(60);
		const hiddenReads = reads;
		await act(async () => fireVisibilityChange(true));
		expect(reads).toBe(hiddenReads);
		setDocumentHidden(false);
		current = removedDay();
		await flush(80);
		expect(reads).toBeGreaterThan(hiddenReads);
		expect(WORKLOG_REREAD_MS).toBe(30_000);
	});

	test("nothing changed: the view, the draft, focus and the announcer are left alone", async () => {
		const m = await editing("mine");
		const before = { view: m.day().view, draft: m.day().draft, focus: m.day().focus };
		current = generated();
		said.length = 0;
		await regainFocus();
		expect(m.day().view).toBe(before.view);
		expect(m.day().draft).toBe(before.draft);
		expect(m.day().focus).toBe(before.focus);
		expect(said).toEqual([]);
	});

	test("a failed read changes nothing", async () => {
		const m = await editing("mine");
		const view = m.day().view;
		analysisApi.getWorklogDay = refused(500, "boom");
		await regainFocus();
		expect(m.day().view).toBe(view);
		expect(m.day().loadError).toBeNull();
		expect(m.day().draft?.text).toBe("mine");
	});

	test("an opened version is read again, and closes when it is gone", async () => {
		current = edited("mine", "t1");
		analysisApi.getWorklogVersion = async () =>
			({ run: { kind: "run", id: "r1" }, edit: null }) as unknown as WorklogVersionView;
		const m = await mount();
		await m.run((d) => d.openVersion(entry("r1", null, false)));
		expect(m.day().opened).not.toBeNull();
		analysisApi.getWorklogVersion = refused(409, "worklog_version_gone");
		await regainFocus();
		expect(m.day().opened).toBeNull();
	});

	test("the other version's text in a conflict goes with its log", async () => {
		const m = await editing("mine");
		current = edited("theirs", "t9");
		analysisApi.saveWorklogEdit = refused(409, "worklog_version_conflict");
		await m.run((d) => d.save());
		current = { ...removedDay(), choiceToken: "t9" };
		await regainFocus();
		expect(m.day().conflict?.otherText ?? null).toBeNull();
	});
});
