import { beforeEach, describe, expect, test } from "bun:test";
import { useDashboardScopeStore } from "./dashboard-scope-store.js";

describe("the dashboard's tab, status card and search live in the scope store", () => {
	beforeEach(() => {
		const s = useDashboardScopeStore.getState();
		s.setTab("active");
		s.setStatusFilter(null);
		s.setSearch("");
	});

	test("defaults: Active tab, no status card, no search", () => {
		const s = useDashboardScopeStore.getState();
		expect([s.tab, s.statusFilter, s.search]).toEqual(["active", null, ""]);
	});

	test("selecting the selected status card clears it; another card replaces it", () => {
		const s = useDashboardScopeStore.getState();
		s.toggleStatusFilter("waiting");
		expect(useDashboardScopeStore.getState().statusFilter).toBe("waiting");
		s.toggleStatusFilter("working");
		expect(useDashboardScopeStore.getState().statusFilter).toBe("working");
		s.toggleStatusFilter("working");
		expect(useDashboardScopeStore.getState().statusFilter).toBeNull();
	});

	test("tab and search are plain setters", () => {
		const s = useDashboardScopeStore.getState();
		s.setTab("archived");
		s.setSearch("deploy");
		const now = useDashboardScopeStore.getState();
		expect([now.tab, now.search]).toEqual(["archived", "deploy"]);
	});
});
