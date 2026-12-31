import { describe, expect, test } from "bun:test";
import { type StatsWithTabs, expectedListTotal, tabBadgeCount } from "./dashboard-counts.js";
import {
	cardDropFor,
	finishedGroupByStorageKey,
	groupByStorageKey,
	isFinishedTab,
	parseFinishedGroupBy,
	parseGroupBy,
} from "./dashboard-groups.js";
import { groupByOptions } from "./dashboard-machines.js";
import { recentEmptyState, widerWindow } from "./dashboard-recent-empty.js";
import {
	effectiveTab,
	parseRecentWindow,
	recentAnnouncement,
	recentHint,
	recentOlderNote,
	recentTabAvailable,
	recentWindowStorageKey,
} from "./dashboard-recent.js";

const stats = (recentCounts?: StatsWithTabs["recentCounts"]) =>
	({
		total: 10,
		operational: { waiting: 0, working: 0, idle: 0, error: 0 },
		tabCounts: { active: 2, completed: 7, archived: 1 },
		...(recentCounts ? { recentCounts } : {}),
	}) as unknown as StatsWithTabs;

describe("Recent tab availability", () => {
	test("offered only where the server counts it", () => {
		expect(recentTabAvailable(stats({ "24h": 1, "7d": 2, "30d": 3 }))).toBe(true);
		expect(recentTabAvailable(stats())).toBe(false);
		expect(recentTabAvailable(null)).toBe(false);
	});

	test("Recent falls back to Completed in Classic and on an older server, not while loading", () => {
		const counted = stats({ "24h": 1, "7d": 2, "30d": 3 });
		expect(effectiveTab("recent", { current: true, stats: counted })).toBe("recent");
		expect(effectiveTab("recent", { current: true, stats: null })).toBe("recent");
		expect(effectiveTab("recent", { current: true, stats: stats() })).toBe("completed");
		expect(effectiveTab("recent", { current: false, stats: counted })).toBe("completed");
		expect(effectiveTab("active", { current: false, stats: null })).toBe("active");
	});
});

describe("Recent window", () => {
	test("stored per person; anything unknown reads as 24 hours", () => {
		expect(recentWindowStorageKey("u1")).toBe("agentpulse.dashboard.recentWindow.u1");
		expect(recentWindowStorageKey(null)).toBe("agentpulse.dashboard.recentWindow.anonymous");
		expect(parseRecentWindow("7d")).toBe("7d");
		expect(parseRecentWindow("1y")).toBe("24h");
		expect(parseRecentWindow(null)).toBe("24h");
	});

	test("widens one step at a time and stops at 30 days", () => {
		expect(widerWindow("24h")).toBe("7d");
		expect(widerWindow("7d")).toBe("30d");
		expect(widerWindow("30d")).toBeNull();
	});

	test("badge and expected total are the window's own count", () => {
		const s = stats({ "24h": 1, "7d": 4, "30d": 6 });
		expect(tabBadgeCount("recent", s, null, "7d")).toBe(4);
		expect(tabBadgeCount("recent", s, null)).toBe(1);
		expect(tabBadgeCount("recent", stats(), null, "7d")).toBeUndefined();
		expect(expectedListTotal({ tab: "recent", status: null, stats: s, recentWindow: "30d" })).toBe(
			6,
		);
		expect(tabBadgeCount("completed", s, null, "7d")).toBe(7);
	});
});

describe("Recent copy", () => {
	test("hint and announcement", () => {
		expect(recentHint("24h")).toBe(
			"Sessions that finished in the last 24 hours, by when they were last active.",
		);
		expect(recentAnnouncement("7d", 14)).toBe("14 sessions finished in the last 7 days.");
		expect(recentAnnouncement("7d", 1)).toBe("1 session finished in the last 7 days.");
		expect(recentAnnouncement("30d", 0)).toBe("No sessions finished in the last 30 days.");
		expect(recentAnnouncement("24h", undefined)).toBe(
			"Showing sessions that finished in the last 24 hours.",
		);
	});

	test("an empty window offers to widen and to see everything finished", () => {
		expect(recentEmptyState({ window: "24h", search: "", completedTotal: 5 })).toEqual({
			heading: "Nothing finished in the last 24 hours",
			body: "Widen to the last 7 days, or see everything that has finished.",
			widen: "7d",
			seeAllCompleted: true,
		});
		const widest = recentEmptyState({ window: "30d", search: "", completedTotal: 0 });
		expect(widest.widen).toBeNull();
		expect(widest.seeAllCompleted).toBe(false);
		expect(recentEmptyState({ window: "7d", search: " api ", completedTotal: 0 }).heading).toBe(
			'No matches for "api" in the last 7 days',
		);
	});

	test("the note under a complete list says how many older ones Completed holds", () => {
		expect(recentOlderNote({ window: "24h", recent: 2, completed: 9 })).toBe(
			"7 older finished sessions are on the Completed tab.",
		);
		expect(recentOlderNote({ window: "24h", recent: 8, completed: 9 })).toBe(
			"1 older finished session is on the Completed tab.",
		);
		expect(recentOlderNote({ window: "24h", recent: 9, completed: 9 })).toBeNull();
		expect(recentOlderNote({ window: "24h", recent: undefined, completed: 9 })).toBeNull();
	});
});

describe("grouping finished work", () => {
	test("Recent and Completed group by Day unless the person chose another", () => {
		expect(isFinishedTab("recent")).toBe(true);
		expect(isFinishedTab("completed")).toBe(true);
		expect(isFinishedTab("archived")).toBe(false);
		expect(parseFinishedGroupBy(null)).toBe("day");
		expect(parseFinishedGroupBy("project")).toBe("project");
		expect(parseFinishedGroupBy("nonsense")).toBe("day");
	});

	test("the Active tab never groups by Day, and the two choices are stored apart", () => {
		expect(parseGroupBy("day")).toBe("project");
		expect(finishedGroupByStorageKey("u")).not.toBe(groupByStorageKey("u"));
	});

	test("Day is offered first on finished tabs only, and a day card leaves nothing out", () => {
		expect(groupByOptions({ team: false, machineControl: false, finished: true })).toEqual([
			"day",
			"project",
			"agent",
		]);
		expect(groupByOptions({ team: true, machineControl: true })).not.toContain("day");
		expect(cardDropFor("day")).toBeNull();
	});
});
