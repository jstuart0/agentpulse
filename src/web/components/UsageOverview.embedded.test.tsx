import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import UsageOverview from "./UsageOverview.js";

const scope = { owner: "all", excludeScratch: true, host: "" } as never;

describe("UsageOverview inside the dashboard's usage panel", () => {
	test("embedded: a heading and no toggle of its own", () => {
		const html = renderToStaticMarkup(
			createElement(UsageOverview, { scope, viewerUserId: null, embedded: true }),
		);
		expect(html).toContain("Token usage");
		expect(html).not.toContain("Show usage");
		expect(html).not.toContain("Hide usage");
		expect(html).not.toContain("<button");
	});

	test("on its own (Classic): still the Show usage toggle", () => {
		const html = renderToStaticMarkup(createElement(UsageOverview, { scope, viewerUserId: null }));
		expect(html).toContain("Show usage");
	});
});
