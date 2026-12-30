import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { useLabsStore } from "../stores/labs-store.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { useUserStore } from "../stores/user-store.js";
import { installGoldenEnvironment } from "../test-utils/golden.js";
import { followLiveState } from "../test-utils/live-stores.js";
import { Layout } from "./Layout.js";

installGoldenEnvironment();

let undo: () => void;
beforeEach(() => {
	undo = followLiveState(useUserStore, useLabsStore, useUiVariantStore);
	useUiVariantStore.setState({ variant: "current" });
});
afterEach(() => undo());

const allOn = {
	inbox: true,
	digest: true,
	askAssistant: true,
	analysisReports: true,
} as never;

function sidebar(flags: unknown) {
	useLabsStore.setState({ flags: flags as never });
	const html = renderToStaticMarkup(
		createElement(MemoryRouter, { initialEntries: ["/"] }, createElement(Layout)),
	);
	const aside = /<aside[\s\S]*?<\/aside>/.exec(html)?.[0] ?? "";
	return {
		aside,
		headings: [
			...aside.matchAll(/uppercase tracking-wider text-muted-foreground[^>]*>([^<]+)</g),
		].map((m) => m[1]),
		hrefs: [...aside.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map((m) => m[1]),
	};
}

describe("the Current layout's grouped nav (M1)", () => {
	test("Work, Library and Setup, in that order, with Labs items placed in their group", () => {
		const { headings, hrefs } = sidebar(allOn);
		expect(headings).toEqual(["Work", "Library", "Setup"]);
		expect(hrefs.slice(0, 8)).toEqual([
			"/",
			"/inbox",
			"/ask",
			"/search",
			"/projects",
			"/templates",
			"/analysis",
			"/digest",
		]);
		expect(hrefs.slice(8)).toContain("/hosts");
		expect(hrefs.slice(8)).toContain("/setup");
		expect(hrefs.slice(8).some((h) => h.startsWith("/settings"))).toBe(true);
	});

	test("a Labs item shows only while its flag is explicitly on, and carries the Labs badge", () => {
		const loading = sidebar(null);
		expect(loading.hrefs).not.toContain("/inbox");
		expect(loading.hrefs).not.toContain("/analysis");
		expect(loading.hrefs).toContain("/search");
		const off = sidebar({
			inbox: false,
			digest: true,
			askAssistant: false,
			analysisReports: false,
		});
		expect(off.hrefs).toContain("/digest");
		expect(off.hrefs).not.toContain("/inbox");
		expect(off.hrefs).not.toContain("/ask");
		const on = sidebar(allOn);
		expect(on.aside.match(/Labs/g)?.length).toBe(4);
	});

	test("the top bar has no Admin menu (Setup and Hosts are in the sidebar), and Classic still does", () => {
		const bar = (variant: "current" | "classic") => {
			useUiVariantStore.setState({ variant });
			useLabsStore.setState({ flags: allOn });
			const html = renderToStaticMarkup(
				createElement(MemoryRouter, { initialEntries: ["/"] }, createElement(Layout)),
			);
			return /<div class="hidden md:flex relative z-30[\s\S]*?<\/svg>\s*(Admin|Machines)/.test(
				html,
			);
		};
		expect(bar("current")).toBe(false);
		expect(bar("classic")).toBe(true);
	});
});
