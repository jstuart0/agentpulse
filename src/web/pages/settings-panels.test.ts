import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	notifyEveryTurn,
	notifyNewSession,
	setNotifyEveryTurn,
	setNotifyNewSession,
} from "../lib/turn-stopped-notification.js";
import {
	NOTIFY_EVERY_TURN_ROW,
	NOTIFY_NEW_SESSION_ROW,
	aiSettingsHref,
	panelAnchorId,
	panelFromSearch,
	panelToReveal,
	resolvePanel,
} from "./settings-panels.js";

describe("panelFromSearch", () => {
	test("?panel=account and ?panel=team", () => {
		expect(panelFromSearch("?panel=account")).toBe("account");
		expect(panelFromSearch("?panel=team")).toBe("team");
		expect(panelFromSearch("?x=1&panel=team")).toBe("team");
	});

	test("anything else is no panel", () => {
		expect(panelFromSearch("")).toBeNull();
		expect(panelFromSearch("?panel=billing")).toBeNull();
		expect(panelFromSearch("?panel=")).toBeNull();
		expect(panelFromSearch("?panel=TEAM")).toBeNull();
	});
});

describe("panelAnchorId and resolvePanel", () => {
	test("each panel has its own anchor", () => {
		expect(panelAnchorId("account")).toBe("settings-account");
		expect(panelAnchorId("team")).toBe("settings-team");
	});

	test("the team section is always there; the account panel only for accounts that have a password", () => {
		expect(resolvePanel("team", { account: false })).toBe("team");
		expect(resolvePanel("account", { account: true })).toBe("account");
		expect(resolvePanel("account", { account: false })).toBeNull();
		expect(resolvePanel(null, { account: true })).toBeNull();
	});
});

describe("the labs and ai panels (AGEN-69)", () => {
	test("TC-7.32a both resolve from the query and have anchors", () => {
		expect(panelFromSearch("?panel=labs")).toBe("labs");
		expect(panelFromSearch("?panel=ai")).toBe("ai");
		expect(panelAnchorId("labs")).toBe("settings-labs");
		expect(panelAnchorId("ai")).toBe("settings-ai");
	});

	test("TC-7.32b labs is always there; ai falls back when unavailable, including when the caller doesn't say", () => {
		expect(resolvePanel("labs", { account: false })).toBe("labs");
		expect(resolvePanel("ai", { account: false, ai: true })).toBe("ai");
		expect(resolvePanel("ai", { account: true, ai: false })).toBeNull();
		expect(resolvePanel("ai", { account: true })).toBeNull();
	});

	test("TC-7.32d the no-provider link is never dead", () => {
		expect(aiSettingsHref(true)).toBe("/settings?panel=ai");
		expect(aiSettingsHref(false)).toBe("/settings");
	});
});

describe("panelToReveal (AGEN-69 phase 8a)", () => {
	test("?panel=ai opens the AI section only when the page has one; labs and team always", () => {
		expect(panelToReveal("?panel=ai", { account: true, ai: true })).toBe("ai");
		expect(panelToReveal("?panel=ai", { account: true, ai: false })).toBeNull();
		expect(panelToReveal("?panel=labs", { account: false, ai: false })).toBe("labs");
		expect(panelToReveal("?panel=team", { account: false, ai: false })).toBe("team");
	});

	test("account still needs a local account; anything else is nothing", () => {
		expect(panelToReveal("?panel=account", { account: false, ai: true })).toBeNull();
		expect(panelToReveal("?panel=account", { account: true, ai: true })).toBe("account");
		expect(panelToReveal("", { account: true, ai: true })).toBeNull();
		expect(panelToReveal("?panel=nope", { account: true, ai: true })).toBeNull();
	});
});

describe("the updates panel (AGEN-155)", () => {
	test("?panel=updates resolves and has an anchor, always on the page", () => {
		expect(panelFromSearch("?panel=updates")).toBe("updates");
		expect(panelAnchorId("updates")).toBe("settings-updates");
		expect(resolvePanel("updates", { account: false })).toBe("updates");
		expect(panelToReveal("?panel=updates", { account: false, ai: false })).toBe("updates");
	});
});

describe("notify on every turn toggle", () => {
	const g = globalThis as unknown as Record<string, unknown>;
	// Saved per test, not when the file loads: a value another file set before this test must come back,
	// and one that wasn't there must stay absent.
	let saved: Record<string, unknown> = {};
	const store = new Map<string, string>();
	beforeEach(() => {
		saved = { window: g.window, localStorage: g.localStorage };
		store.clear();
		g.window = globalThis;
		g.localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		};
	});
	afterEach(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete g[key];
			else g[key] = value;
		}
	});

	test("it is off until chosen, on after the toggle, off again after the next, in this browser's storage", () => {
		expect(notifyEveryTurn()).toBe(false);
		setNotifyEveryTurn(true);
		expect(notifyEveryTurn()).toBe(true);
		expect(store.get("agentpulse-notify-every-turn")).toBe("true");
		setNotifyEveryTurn(false);
		expect(notifyEveryTurn()).toBe(false);
	});

	test("notify when a session starts is off until chosen, independent of every-turn", () => {
		expect(notifyNewSession()).toBe(false);
		setNotifyNewSession(true);
		expect(notifyNewSession()).toBe(true);
		expect(notifyEveryTurn()).toBe(false);
		expect(store.get("agentpulse-notify-new-session")).toBe("true");
		expect(NOTIFY_NEW_SESSION_ROW.detail).toContain("This browser only.");
	});

	test("the row says what it does and that it is this browser's", () => {
		expect(NOTIFY_EVERY_TURN_ROW.label).toBe("Notify on every turn");
		expect(NOTIFY_EVERY_TURN_ROW.detail).toContain("This browser only.");
	});
});
