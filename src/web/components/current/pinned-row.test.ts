import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closedTabsNotice } from "../../hooks/useRestoredTabsCheck.js";
import { ApiError } from "../../lib/api.js";
import { checkSessions } from "../../lib/session-gone.js";
import { forgetGoneSessions } from "../../stores/forget-gone-sessions.js";
import { useTabsStore } from "../../stores/tabs-store.js";
import { decidePinnedRow, showsPinnedRow, usePinnedRowPref } from "./pinned-row.js";
import { pinnedRowKey } from "./session-list/nav-prefs.js";

describe("deciding the pinned row", () => {
	test("on, told once, for a viewer with more than one restored tab and no choice", () => {
		expect(decidePinnedRow(null, 2)).toEqual({ on: true, remember: true, tell: true });
		expect(decidePinnedRow(null, 12).tell).toBe(true);
	});

	test("off and quiet with one restored tab or none", () => {
		expect(decidePinnedRow(null, 1)).toEqual({ on: false, remember: true, tell: false });
		expect(decidePinnedRow(null, 0).on).toBe(false);
	});

	test("a stored choice always stands and is never told again", () => {
		expect(decidePinnedRow(false, 5)).toEqual({ on: false, remember: false, tell: false });
		expect(decidePinnedRow(true, 1)).toEqual({ on: true, remember: false, tell: false });
	});

	test("the row shows only while on with more than one session open", () => {
		expect(showsPinnedRow(true, 2)).toBe(true);
		expect(showsPinnedRow(true, 1)).toBe(false);
		expect(showsPinnedRow(false, 5)).toBe(false);
		expect(showsPinnedRow(null, 5)).toBe(false);
	});
});

describe("the choice is kept per viewer", () => {
	const files = new Map<string, string>();
	const real = (globalThis as unknown as { window?: unknown }).window;
	beforeEach(() => {
		files.clear();
		(globalThis as unknown as { window: unknown }).window = {
			localStorage: {
				getItem: (k: string) => files.get(k) ?? null,
				setItem: (k: string, v: string) => void files.set(k, v),
			},
		};
		usePinnedRowPref.setState({ viewer: undefined, on: null });
	});
	afterEach(() => {
		(globalThis as unknown as { window?: unknown }).window = real;
	});

	test("setting writes it under the viewer's key, and another viewer starts undecided", () => {
		usePinnedRowPref.getState().load("u1");
		usePinnedRowPref.getState().set(false);
		expect(files.get(pinnedRowKey("u1"))).toBe("0");
		usePinnedRowPref.getState().load("u2");
		expect(usePinnedRowPref.getState().on).toBeNull();
		usePinnedRowPref.getState().load("u1");
		expect(usePinnedRowPref.getState().on).toBe(false);
	});
});

describe("a session deleted while the row is hidden", () => {
	test("is gone from the row when it is opened after a reload, and the toast text names it", async () => {
		const tab = (id: string) => ({
			sessionId: id,
			displayName: id,
			agentType: "claude_code" as const,
			managedState: null,
		});
		useTabsStore.setState({ tabs: [tab("a"), tab("deleted"), tab("c")] } as never);
		// The restored-tab check (mounted in Layout whether or not the row shows) asks and closes.
		const gone = await checkSessions(
			["a", "deleted", "c"],
			async (id) => {
				if (id === "deleted")
					throw new ApiError(404, "Session not found", { error: "Session not found" });
			},
			{ concurrency: 3 },
		);
		const { closedTabs } = forgetGoneSessions(gone);
		expect(closedTabs).toBe(1);
		expect(closedTabsNotice(closedTabs)).toBe("Closed 1 tab for a session that was deleted.");
		// Turning the row on now lists only what is left.
		const open = useTabsStore.getState().tabs.map((t) => t.sessionId);
		expect(open).toEqual(["a", "c"]);
		expect(showsPinnedRow(true, open.length)).toBe(true);
	});
});
