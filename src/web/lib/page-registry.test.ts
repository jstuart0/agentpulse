import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { navItems } from "../components/Layout.js";
import {
	PAGE_REGISTRY,
	type PageKey,
	currentHeadingClass,
	headingIsVisible,
} from "./page-registry.js";

const keys = Object.keys(PAGE_REGISTRY) as PageKey[];
const norm = (t: string) => t.trim().toLowerCase();

describe("page registry (M5)", () => {
	test("no visible heading equals its tab label", () => {
		for (const key of keys) {
			const e = PAGE_REGISTRY[key];
			const cls = currentHeadingClass(key, "text-xl");
			if (norm(e.heading) === norm(e.tab))
				expect({ key, cls }).toEqual({ key, cls: "text-xl md:sr-only" });
			else expect({ key, cls }).toEqual({ key, cls: "text-xl" });
		}
	});

	test("a heading that repeats the tab is still drawn below md (the nav is a closed drawer there) and hidden only from md up", () => {
		let checked = 0;
		for (const key of keys) {
			if (headingIsVisible(key)) continue;
			const tokens = currentHeadingClass(key, "text-xl").split(" ");
			expect(tokens).not.toContain("sr-only");
			expect(tokens).toContain("md:sr-only");
			expect(tokens).toContain("text-xl");
			checked++;
		}
		expect(checked).toBeGreaterThan(0);
	});

	test("the rule has both outcomes in the registry (a positive control)", () => {
		expect(keys.some((k) => headingIsVisible(k))).toBe(true);
		expect(keys.some((k) => !headingIsVisible(k))).toBe(true);
	});

	test("every nav item's label is the tab of a registered page", () => {
		const tabs = new Set(keys.map((k) => PAGE_REGISTRY[k].tab));
		for (const item of navItems) expect(tabs.has(item.label)).toBe(true);
	});

	test("each registered heading text is what the page draws", () => {
		const files: Partial<Record<PageKey, string>> = {
			dashboard: "DashboardPage",
			search: "SearchPage",
			projects: "ProjectsPage",
			hosts: "HostsPage",
			setup: "SetupPage",
			settings: "SettingsPage",
			ask: "AskPage",
			inbox: "InboxPage",
			digest: "DigestPage",
			templates: "TemplatesPage",
		};
		for (const [key, file] of Object.entries(files)) {
			const src = readFileSync(join(import.meta.dir, "..", "pages", `${file}.tsx`), "utf8");
			expect({ key, has: src.includes(PAGE_REGISTRY[key as PageKey].heading) }).toEqual({
				key,
				has: true,
			});
		}
	});

	test("pages whose heading repeats the tab draw it through PageHeading, never a bare h1", () => {
		const bare = ["Search", "Projects", "Hosts", "Setup", "Settings", "Ask", "Dashboard"];
		const files = [
			"SearchPage",
			"ProjectsPage",
			"HostsPage",
			"SetupPage",
			"SettingsPage",
			"AskPage",
			"DashboardPage",
		];
		for (const f of files) {
			const src = readFileSync(join(import.meta.dir, "..", "pages", `${f}.tsx`), "utf8");
			expect({ f, bareH1: /<h1\b/.test(src), heading: src.includes("<PageHeading") }).toEqual({
				f,
				bareH1: false,
				heading: true,
			});
		}
		expect(bare.length).toBe(files.length);
	});
});
