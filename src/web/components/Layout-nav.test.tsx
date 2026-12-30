import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { useLabsStore } from "../stores/labs-store.js";
import { useUserStore } from "../stores/user-store.js";
import { installGoldenEnvironment } from "../test-utils/golden.js";
import { followLiveState } from "../test-utils/live-stores.js";
import { Layout } from "./Layout.js";

installGoldenEnvironment();

let undo: () => void;
beforeEach(() => {
	undo = followLiveState(useUserStore, useLabsStore);
	useLabsStore.setState({ flags: null });
});
afterEach(() => undo());

/** The links in the sidebar and drawer, with whether each is marked current. */
function navLinks(path: string) {
	const html = renderToStaticMarkup(
		createElement(MemoryRouter, { initialEntries: [path] }, createElement(Layout)),
	);
	return [...html.matchAll(/<a\b([^>]*)>/g)].map((m) => ({
		href: /href="([^"]*)"/.exec(m[1] ?? "")?.[1] ?? "",
		current: /aria-current="page"/.test(m[1] ?? ""),
	}));
}

describe("the primary nav (H4)", () => {
	test("no link goes to /sessions", () => {
		for (const path of ["/", "/sessions/s-1", "/inbox"])
			expect(navLinks(path).filter((l) => l.href === "/sessions")).toEqual([]);
	});

	test("Dashboard is current on the dashboard and on a session page, and nothing else is", () => {
		for (const path of ["/", "/sessions/s-1"]) {
			const current = navLinks(path).filter((l) => l.current);
			expect(current.map((l) => l.href)).toEqual(["/"]);
		}
	});

	test("another page marks its own item and not Dashboard", () => {
		const current = navLinks("/search").filter((l) => l.current);
		expect([...new Set(current.map((l) => l.href))]).toEqual(["/search"]);
	});
});
