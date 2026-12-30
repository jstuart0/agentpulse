import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PAGE_REGISTRY, PAGE_WIDTH_CLASS, type PageKey } from "../lib/page-registry.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { PageShell } from "./PageShell.js";

const initial = {
	variant: useUiVariantStore.getInitialState().variant,
	chosen: useUiVariantStore.getInitialState().chosen,
};
function setVariant(variant: "classic" | "current") {
	// A static render reads the store's initial (server) snapshot.
	useUiVariantStore.setState({ variant, chosen: true });
	Object.assign(useUiVariantStore.getInitialState(), { variant, chosen: true });
}
beforeEach(() => setVariant("classic"));
afterEach(() => {
	useUiVariantStore.setState(initial);
	Object.assign(useUiVariantStore.getInitialState(), initial);
});

const render = (props: Record<string, unknown>) =>
	renderToStaticMarkup(
		createElement(PageShell, props as never, createElement("section", { id: "body" }, "body")),
	);

describe("PageShell, Classic", () => {
	test("draws the page's own frame, header and trailer exactly as given, with no shell classes", () => {
		const html = render({
			page: "hosts",
			classic: { outer: "p-3 md:p-6", inner: "max-w-6xl space-y-6" },
			classicHeader: createElement("h1", null, "Hosts"),
			subtitle: "Sub",
			action: createElement("button", { type: "button" }, "Act"),
			after: createElement("aside", null, "after"),
		});
		expect(html).toBe(
			'<div class="p-3 md:p-6"><div class="max-w-6xl space-y-6"><h1>Hosts</h1><section id="body">body</section></div><aside>after</aside></div>',
		);
	});

	test("a one-div frame has no inner element, and the Current subtitle and action are not drawn", () => {
		const html = render({
			page: "search",
			classic: { outer: "p-4 max-w-5xl mx-auto" },
			classicHeader: createElement("h1", null, "Search"),
			subtitle: "Sub",
			action: createElement("button", { type: "button" }, "Act"),
		});
		expect(html).toBe(
			'<div class="p-4 max-w-5xl mx-auto"><h1>Search</h1><section id="body">body</section></div>',
		);
	});

	test("classicTree is returned untouched", () => {
		const html = render({
			page: "settings",
			classicTree: createElement("div", { className: "mine" }, "tree"),
		});
		expect(html).toBe('<div class="mine">tree</div>');
	});
});

describe("PageShell, Current", () => {
	beforeEach(() => setVariant("current"));
	const pages = Object.keys(PAGE_REGISTRY) as PageKey[];

	test("every page gets its registry width, one header with the subtitle and the action on the right", () => {
		for (const page of pages) {
			const html = render({
				page,
				classic: { outer: "classic-outer" },
				classicHeader: createElement("h1", null, "classic"),
				subtitle: "The subtitle",
				action: createElement("button", { type: "button" }, "Act"),
			});
			expect(html, page).toContain(`mx-auto ${PAGE_WIDTH_CLASS[PAGE_REGISTRY[page].width]} `);
			expect(html, page).not.toContain("classic-outer");
			expect(html, page).not.toContain(">classic<");
			expect(html.match(/<header /g)?.length, page).toBe(1);
			expect(html, page).toContain("The subtitle");
			expect(html, page).toContain(">Act</button>");
			// The action sits after the heading block, so it is on the right.
			expect(html.indexOf("The subtitle"), page).toBeLessThan(html.indexOf(">Act<"));
			expect(html, page).toContain(`>${PAGE_REGISTRY[page].heading}</h1>`);
		}
	});

	test("the dashboard asks for the container only", () => {
		const html = render({
			page: "dashboard",
			classic: { outer: "p-3" },
			noHeader: true,
			stack: false,
		});
		expect(html).not.toContain("<header");
		expect(html).not.toContain("<h1");
		expect(html).toContain('class="mx-auto max-w-6xl p-3 md:p-6"');
	});

	test("the heading id and the badge are kept", () => {
		const html = render({
			page: "hosts",
			classic: { outer: "x" },
			headingId: "hosts-heading",
			badge: createElement("span", null, "Labs"),
		});
		expect(html).toContain('id="hosts-heading"');
		expect(html).toContain("<span>Labs</span>");
	});

	test("a heading that only repeats the tab is hidden from md up (registry rule), not removed", () => {
		const html = render({ page: "hosts", classic: { outer: "x" } });
		expect(html).toContain("md:sr-only");
	});

	test("trailers come after the content in the one container", () => {
		const html = render({
			page: "projects",
			classic: { outer: "x" },
			after: createElement("aside", null, "a"),
		});
		expect(html.indexOf('id="body"')).toBeLessThan(html.indexOf("<aside>"));
	});
});
