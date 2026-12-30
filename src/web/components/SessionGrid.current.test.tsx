import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { useSessionStore } from "../stores/session-store.js";
import { useUserStore } from "../stores/user-store.js";
import { GOLDEN_SESSIONS } from "../test-utils/golden-fixtures.js";
import { installGoldenEnvironment } from "../test-utils/golden.js";
import { followLiveState } from "../test-utils/live-stores.js";
import { SessionGrid } from "./SessionGrid.js";

installGoldenEnvironment();

let undo: () => void;
beforeEach(() => {
	undo = followLiveState(useUserStore, useSessionStore);
	useUserStore.setState({
		authenticated: true,
		loaded: true,
		userId: "u-1",
		effectiveRole: "admin",
	});
	useSessionStore.setState({ sessions: GOLDEN_SESSIONS, isLoading: false });
});
afterEach(() => undo());

function render(current: boolean, filter = "active") {
	return renderToStaticMarkup(
		createElement(
			MemoryRouter,
			{ initialEntries: ["/"] },
			createElement(SessionGrid, {
				sessions: GOLDEN_SESSIONS,
				isLoading: false,
				filter,
				searchQuery: "",
				current,
			}),
		),
	);
}

describe("grouped cards in the Current layout", () => {
	test("Classic: every card says its folder and keeps Mark as seen on a waiting session", () => {
		const html = render(false);
		expect(html).toContain('title="/work/agentpulse"');
		expect(html).toContain("Mark as seen");
	});

	test("Current: the card leaves out the folder its group header says, and a waiting card has no Mark as seen", () => {
		const html = render(true);
		expect(html).not.toContain('title="/work/agentpulse"');
		expect(html).not.toContain("Mark as seen");
	});

	test("Current: a group of one is a compact row (its folder is kept: no header says it)", () => {
		const html = render(true);
		expect(html).toContain("other-repo");
	});

	test("Current: an error card keeps Dismiss error", () => {
		expect(render(true)).toContain("Dismiss error");
		expect(render(false)).toContain("Dismiss error");
	});
});
