import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { FileChangeDetail, FileChangeIndex } from "../../../shared/file-changes.js";
import type { SessionEvent } from "../../../shared/types.js";
import { ApiError } from "../../lib/api.js";
import type { FileChangesApi } from "../../lib/file-changes-api.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { detailEdit, edit, indexPage, prompt } from "../../test-utils/file-changes.js";
import {
	deferred,
	installDomStubs,
	removeDomStubs,
	renderHook,
} from "../../test-utils/render-hook.js";
import { buildSections } from "./file-changes-view.js";
import { newestEditEventId } from "./newest-edit.js";
import {
	type FileChangesClock,
	type FileChangesInput,
	REFRESH_MAX_WAIT_MS,
	REFRESH_QUIET_MS,
	useFileChanges,
} from "./useFileChanges.js";

/** A clock the test moves by hand. */
function fakeClock() {
	let now = 0;
	let next = 1;
	const timers = new Map<number, { at: number; run: () => void }>();
	const clock: FileChangesClock = {
		now: () => now,
		set: (run, ms) => {
			timers.set(next, { at: now + ms, run });
			return next++;
		},
		clear: (handle) => void timers.delete(handle as number),
	};
	return {
		clock,
		async advance(ms: number) {
			const end = now + ms;
			await act(async () => {
				for (;;) {
					const due = [...timers]
						.filter(([, t]) => t.at <= end)
						.sort((a, b) => a[1].at - b[1].at)[0];
					if (!due) break;
					timers.delete(due[0]);
					now = due[1].at;
					due[1].run();
					await settle();
				}
				now = end;
				await settle();
			});
		},
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const run = async (work: () => unknown) => {
	await act(async () => {
		work();
		await settle();
	});
};

let pages: (FileChangeIndex | Error | Promise<FileChangeIndex>)[] = [];
let details: ((ids: readonly number[]) => Promise<FileChangeDetail>) | null = null;
const asked: { sessionId: string; beforeId?: number }[] = [];
const detailAsked: number[][] = [];
let time: ReturnType<typeof fakeClock>;
let resting = true;

const first = indexPage([prompt(1)], [edit(2)]);
const grown = indexPage([prompt(1)], [edit(2), edit(3)]);

const api: FileChangesApi = {
	getIndex: async (sessionId, beforeId) => {
		asked.push({ sessionId, beforeId });
		const answer = pages.length > 1 ? pages.shift() : pages[0];
		if (answer instanceof Error) throw answer;
		return answer as FileChangeIndex;
	},
	getDetail: async (_sessionId, ids) => {
		detailAsked.push([...ids]);
		if (details) return details(ids);
		return { v: 1, edits: ids.map((id) => detailEdit(id)), notReturned: [], notFound: [] };
	},
};

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());
const mounted: { unmount(): Promise<void> }[] = [];
beforeEach(() => {
	pages = [first];
	details = null;
	asked.length = 0;
	detailAsked.length = 0;
	resting = true;
	time = fakeClock();
	useConnectionStore.setState({ lastConnectedAt: null, wsState: "reconnecting" });
});
afterEach(async () => {
	for (const h of mounted.splice(0)) await h.unmount();
});

async function mount(over: Partial<FileChangesInput> = {}) {
	let props: FileChangesInput = {
		sessionId: "s1",
		fork: false,
		newestEditId: 2,
		reloadToken: 0,
		atRest: () => resting,
		api,
		clock: time.clock,
		...over,
	};
	const h = renderHook((p: FileChangesInput) => useFileChanges(p), props);
	mounted.push(h);
	const render = async (change: Partial<FileChangesInput> = {}) => {
		props = { ...props, ...change };
		await h.render(props);
		await run(() => {});
	};
	await render();
	const value = () => h.current.value as ReturnType<typeof useFileChanges>;
	const editIds = () => value().state.list?.edits.map((e) => e.eventId);
	const firstKey = () => buildSections(value().state.list as never)[0]?.files[0]?.key as string;
	return { render, value, editIds, firstKey };
}

describe("useFileChanges: live refresh", () => {
	test("reads once on opening, then 1.5 s after a newer edit row", async () => {
		const h = await mount();
		expect(asked).toHaveLength(1);
		expect(h.value().state.phase).toBe("ready");
		pages = [grown];
		await h.render({ newestEditId: 3 });
		await time.advance(REFRESH_QUIET_MS - 1);
		expect(asked).toHaveLength(1);
		await time.advance(1);
		expect(asked).toHaveLength(2);
		expect(h.editIds()).toEqual([2, 3]);
		await time.advance(60_000);
		expect(asked).toHaveLength(2);
	});

	test("steady edits still refresh by 10 s", async () => {
		const h = await mount();
		for (let i = 0; i < 9; i++) {
			await h.render({ newestEditId: 3 + i });
			await time.advance(1_000);
		}
		expect(asked).toHaveLength(1);
		await h.render({ newestEditId: 30 });
		await time.advance(REFRESH_MAX_WAIT_MS - 9_000);
		expect(asked).toHaveLength(2);
	});

	test("a Bash or PreToolUse row starts none", async () => {
		const event = (id: number, eventType: string, toolName: string) =>
			({ id, eventType, toolName }) as SessionEvent;
		const before = [event(2, "PostToolUse", "Edit")];
		const h = await mount({ newestEditId: newestEditEventId(before) });
		await h.render({
			newestEditId: newestEditEventId([
				...before,
				event(3, "PostToolUse", "Bash"),
				event(4, "PreToolUse", "Edit"),
			]),
		});
		await time.advance(60_000);
		expect(asked).toHaveLength(1);
	});

	test("a page is held while a file is open and applied by the button", async () => {
		const h = await mount();
		await run(() => h.value().actions.toggle(h.firstKey()));
		pages = [grown];
		await h.render({ newestEditId: 3 });
		await time.advance(REFRESH_QUIET_MS);
		expect(h.value().state.held).toBe(true);
		expect(h.editIds()).toEqual([2]);
		await run(() => h.value().actions.showNew());
		expect(h.value().state.held).toBe(false);
		expect(h.editIds()).toEqual([2, 3]);
		// The open file's new edit is asked for.
		expect(detailAsked).toEqual([[2], [3]]);
	});

	test("a reader who isn't at rest gets the button too; a page that changes nothing is dropped", async () => {
		const h = await mount();
		resting = false;
		await h.render({ newestEditId: 3 });
		await time.advance(REFRESH_QUIET_MS);
		expect(h.value().state.held).toBe(false);
		pages = [grown];
		await h.render({ newestEditId: 4 });
		await time.advance(REFRESH_QUIET_MS);
		expect(h.value().state.held).toBe(true);
	});

	test("a failed refresh keeps the list and is retried once per page reload", async () => {
		const h = await mount();
		pages = [new ApiError(500, "no")];
		await h.render({ newestEditId: 3 });
		await time.advance(REFRESH_QUIET_MS);
		expect(h.value().state.refreshFailed).toBe(true);
		expect(h.editIds()).toEqual([2]);
		await time.advance(60_000);
		expect(asked).toHaveLength(2);
		await h.render({ reloadToken: 1 });
		await time.advance(REFRESH_QUIET_MS);
		expect(asked).toHaveLength(3);
		// Reloads that come quickly don't make retries closer than the page's interval.
		await h.render({ reloadToken: 2 });
		await time.advance(2_000);
		await h.render({ reloadToken: 3 });
		await time.advance(2_000);
		expect(asked).toHaveLength(3);
		pages = [grown];
		await time.advance(10_000);
		expect(asked).toHaveLength(4);
		expect(h.value().state.refreshFailed).toBe(false);
	});

	test("with the socket down, an edit seen only by the page's reload starts one refresh", async () => {
		const h = await mount();
		pages = [grown];
		await h.render({ newestEditId: 3, reloadToken: 1 });
		await time.advance(REFRESH_QUIET_MS);
		expect(asked).toHaveLength(2);
		for (let i = 2; i < 12; i++) {
			await h.render({ reloadToken: i });
			await time.advance(10_000);
		}
		expect(asked).toHaveLength(2);
	});

	test("a reconnect starts exactly one refresh, held while a file is open; the first connection none", async () => {
		const h = await mount();
		await run(() => useConnectionStore.setState({ lastConnectedAt: 100 }));
		await time.advance(60_000);
		expect(asked).toHaveLength(1);
		await run(() => h.value().actions.toggle(h.firstKey()));
		pages = [grown];
		await run(() => useConnectionStore.setState({ lastConnectedAt: 200 }));
		await time.advance(60_000);
		expect(asked).toHaveLength(2);
		expect(h.value().state.held).toBe(true);
	});
});

describe("useFileChanges: reading", () => {
	test("a late answer for the previous session is ignored", async () => {
		const late = deferred<FileChangeIndex>();
		pages = [late.promise, indexPage([prompt(8)], [edit(9)])];
		const h = await mount();
		await h.render({ sessionId: "s2" });
		expect(h.editIds()).toEqual([9]);
		await run(() => late.resolve(first));
		expect(h.editIds()).toEqual([9]);
		expect(asked.map((a) => a.sessionId)).toEqual(["s1", "s2"]);
	});

	test("a fork asks for nothing, where any other session asks once", async () => {
		const fork = await mount({ fork: true });
		await fork.render({ newestEditId: 5 });
		await time.advance(60_000);
		expect(asked).toHaveLength(0);
		await mount({ fork: false });
		expect(asked).toHaveLength(1);
	});

	test("a busy first read is asked once more after the stated wait, then fails with a retry", async () => {
		pages = [new ApiError(503, "busy", { error: "busy" }, 2)];
		const h = await mount();
		expect(h.value().state.phase).toBe("loading");
		await time.advance(2_000);
		expect(asked).toHaveLength(2);
		expect(h.value().state.phase).toBe("error");
		pages = [first];
		await run(() => h.value().actions.retry());
		expect(h.value().state.phase).toBe("ready");
	});

	test("load older appends from the cursor and says how many prompts it added", async () => {
		pages = [indexPage([prompt(10)], [edit(11)], 10), indexPage([prompt(1)], [edit(2)])];
		const h = await mount();
		let added: number | null = null;
		await act(async () => {
			added = await h.value().actions.loadOlder();
		});
		expect(added).toEqual({ prompts: 1, edits: 1, more: false });
		expect(asked[1]?.beforeId).toBe(10);
		expect(h.editIds()).toEqual([2, 11]);
	});

	test("edits the server left out, gone ones and a failed detail read", async () => {
		pages = [indexPage([prompt(1)], [edit(2), edit(3), edit(4)])];
		details = async (ids) => ({
			v: 1,
			edits: [detailEdit(ids[0] as number)],
			notFound: [4],
			notReturned: [3],
		});
		const h = await mount();
		const key = h.firstKey();
		await run(() => h.value().actions.toggle(key));
		const state = () => h.value().state;
		expect([...state().details.keys()].sort()).toEqual([2, 4]);
		expect(state().details.get(4)).toBe("gone");
		expect(detailAsked).toHaveLength(1);
		details = async () => {
			throw new ApiError(500, "no");
		};
		// The one left out is a gap before a loaded edit, so it is asked for by its own button.
		await run(() => h.value().actions.showMoreEdits(key, 3));
		expect([...state().failed]).toEqual([3]);
		details = null;
		await run(() => h.value().actions.retryDetails(key));
		expect(state().details.has(3)).toBe(true);
		expect(state().failed.size).toBe(0);
	});

	test("more than a batch of edits is asked for 20 at a time", async () => {
		pages = [
			indexPage(
				[prompt(1)],
				Array.from({ length: 25 }, (_, i) => edit(2 + i)),
			),
		];
		const h = await mount({ newestEditId: 26 });
		await run(() => h.value().actions.toggle(h.firstKey()));
		expect(detailAsked.map((b) => b.length)).toEqual([20]);
		await run(() => h.value().actions.showMoreEdits(h.firstKey()));
		expect(detailAsked.map((b) => b.length)).toEqual([20, 5]);
	});

	test("loads the edits a gap names, not the ones at the end", async () => {
		const many = indexPage(
			[prompt(1)],
			Array.from({ length: 60 }, (_, i) => edit(100 + i)),
		);
		pages = [many];
		const h = await mount();
		const key = h.firstKey();
		await run(() => h.value().actions.toggle(key));
		await run(() => h.value().actions.showMoreEdits(key, 140));
		expect(detailAsked.at(-1)).toEqual(Array.from({ length: 20 }, (_, i) => 140 + i));
		// With no start given it is what follows the last loaded edit: the gap keeps its own button.
		await run(() => h.value().actions.showMoreEdits(key));
		expect(detailAsked).toHaveLength(2);
		expect(h.value().state.details.has(120)).toBe(false);
	});

	test("a gap's button stops where the gap does", async () => {
		pages = [
			indexPage(
				[prompt(1)],
				Array.from({ length: 60 }, (_, i) => edit(100 + i)),
			),
		];
		// Edits 21 to 30 are left out of the first answer, so loaded ones sit on both sides.
		details = async (ids) => ({
			v: 1,
			edits: ids.filter((id) => id < 120).map((id) => detailEdit(id)),
			notReturned: ids.filter((id) => id >= 120),
			notFound: [],
		});
		const h = await mount();
		const key = h.firstKey();
		await run(() => h.value().actions.toggle(key));
		details = null;
		await run(() => h.value().actions.showMoreEdits(key, 130));
		await run(() => h.value().actions.showMoreEdits(key, 120));
		expect(detailAsked.at(-1)).toEqual(Array.from({ length: 10 }, (_, i) => 120 + i));
	});
});
