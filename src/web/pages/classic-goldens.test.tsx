/**
 * Golden markup for the Classic layout (UI usability campaign, Phase 0.2). Every later phase must match
 * these apart from entries in ALLOWED_CLASSIC_DELTAS (test-utils/classic-deltas.ts).
 *
 * What is rendered, honestly:
 * - The shell (`Layout`) and the dashboard and Settings pages are rendered whole, with seeded stores. Their
 *   data loads happen in effects, which a static render never runs, so the dashboard draws the seeded
 *   session store's cards and Settings draws its initial (not yet loaded) state.
 * - The session page keeps its session in component state fetched in an effect, so it can only render its
 *   skeleton. Its content is rendered from the parts that take the session as props: `SessionHeader` once
 *   per tab (the tab bar, the filters and the actions) and the body components that are separate files
 *   (`ActivityTimeline`, `ChangesView`, `NotesPanel`). The Overview grid is inline in the page and has no
 *   component of its own yet; it is covered by the header with the Overview tab selected. The first phase
 *   that changes it extracts it and adds its golden then.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { Session } from "../../shared/types.js";
import { Layout } from "../components/Layout.js";
import { SessionGrid } from "../components/SessionGrid.js";
import { ActivityTimeline } from "../components/session-detail/ActivityTimeline.js";
import { ChangesView } from "../components/session-detail/SessionChangesTab.js";
import { SessionHeader } from "../components/session-detail/SessionHeader.js";
import { COPY, fromPage } from "../components/session-detail/file-changes-view.js";
import {
	type FileChangesActions,
	type FileChangesState,
	INITIAL_STATE,
} from "../components/session-detail/useFileChanges.js";
import { WORKSPACE_TAB_ORDER, type WorkspaceTabId } from "../lib/session-summary-core.js";
import { resetAiStatusStore, useAiStatusStore } from "../stores/ai-status-store.js";
import { useLabsStore } from "../stores/labs-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useTabsStore } from "../stores/tabs-store.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { useUserStore } from "../stores/user-store.js";
import { ALLOWED_CLASSIC_DELTAS } from "../test-utils/classic-deltas.js";
import { detailEdit, edit, indexPage, prompt, summary } from "../test-utils/file-changes.js";
import { GOLDEN_SESSIONS, goldenEvents } from "../test-utils/golden-fixtures.js";
import {
	classicExpectation,
	hasGolden,
	installGoldenEnvironment,
	maybeWriteGolden,
	readable,
} from "../test-utils/golden.js";
import { followLiveState } from "../test-utils/live-stores.js";
import { DashboardPage } from "./DashboardPage.js";
import { SettingsPage } from "./SettingsPage.js";

installGoldenEnvironment();

const realInitial = {
	variant: useUiVariantStore.getInitialState().variant,
	chosen: useUiVariantStore.getInitialState().chosen,
};
let undo: () => void;
beforeEach(() => {
	// Current is the default now; these goldens are the Classic layout's. A static render reads the store's
	// *initial* state (the server snapshot), so that is what is switched.
	useUiVariantStore.setState({ variant: "classic", chosen: true });
	Object.assign(useUiVariantStore.getInitialState(), { variant: "classic", chosen: true });
	undo = followLiveState(
		useUserStore,
		useLabsStore,
		useAiStatusStore,
		useSessionStore,
		useTabsStore,
	);
	useUserStore.setState({
		user: { name: "Test Person", source: "local", id: "u-1", role: "admin", userId: "u-1" },
		authenticated: true,
		loaded: true,
		userId: "u-1",
		effectiveRole: "admin",
		// Pinned: a file run earlier in the same process can leave the store in team mode.
		mode: "solo",
	});
	useLabsStore.setState({ flags: null });
	useAiStatusStore.setState({
		status: { build: true, runtime: true, killSwitch: false, active: true },
		loadState: "loaded",
	});
	useSessionStore.setState({
		sessions: GOLDEN_SESSIONS,
		isLoading: false,
		totalSessions: GOLDEN_SESSIONS.length,
	});
	useTabsStore.setState({
		tabs: [
			{
				sessionId: "s-working",
				displayName: "swift-falcon",
				agentType: "claude_code",
				managedState: null,
				cwd: "/work/agentpulse",
			},
			{
				sessionId: "s-codex",
				displayName: "amber-lantern",
				agentType: "codex_cli",
				managedState: null,
				cwd: "/work/other-repo",
			},
		],
	});
});
afterEach(() => {
	Object.assign(useUiVariantStore.getInitialState(), realInitial);
	undo();
	resetAiStatusStore();
});

/** Renders, compares with the golden plus its registered deltas, and writes it only in an update run. */
function check(name: string, element: React.ReactElement, location = "/") {
	const html = readable(
		renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [location] }, element)),
	);
	maybeWriteGolden(name, html);
	expect(hasGolden(name)).toBe(true);
	expect(html).toBe(classicExpectation(name));
	return html;
}

const noop = () => {};
function header(session: Session, tab: WorkspaceTabId) {
	return createElement(SessionHeader, {
		session,
		displayName: session.displayName ?? session.sessionId,
		allEvents: goldenEvents(),
		workspaceTab: tab,
		onSelectTab: noop,
		summaryBadge: null,
		mode: "progress",
		onModeChange: noop,
		showTools: false,
		onToggleTools: noop,
		showNoisyTools: false,
		onToggleNoisyTools: noop,
		showSystem: true,
		onToggleSystem: noop,
		onJumpTop: noop,
		onJumpBottom: noop,
		onRename: noop,
		onStop: noop,
		mayStop: true,
		ackAction: null,
	});
}

describe("Classic goldens", () => {
	test("the shell: sidebar, top bar, open-session strip", () => {
		check("shell", <Layout />);
	});

	test("the dashboard with working, waiting, completed and failed cards", () => {
		check("dashboard", <DashboardPage />);
	});

	test("the dashboard grid with working, waiting, completed and failed cards", () => {
		check(
			"dashboard-grid",
			<SessionGrid sessions={GOLDEN_SESSIONS} isLoading={false} filter="active" searchQuery="" />,
		);
	});

	test("Settings, initial state", () => {
		check("settings", <SettingsPage />, "/settings");
	});

	const session = GOLDEN_SESSIONS[0] as Session;
	for (const tab of WORKSPACE_TAB_ORDER.filter(
		(t) => t !== "summary" && t !== "launch" && t !== "ai",
	)) {
		test(`session page, ${tab} tab: header and tab bar`, () => {
			check(`session-${tab}-header`, header(session, tab), "/sessions/s-working");
		});
	}

	test("session page, activity tab: the timeline", () => {
		check(
			"session-activity-body",
			createElement(ActivityTimeline, {
				visibleEvents: goldenEvents(),
				mode: "progress",
				onScroll: noop,
				endRef: createRef<HTMLDivElement>(),
				session,
				allEvents: goldenEvents(),
			}),
			"/sessions/s-working",
		);
	});

	test("session page, changes tab", () => {
		const list = fromPage(
			indexPage(
				[prompt(1, "Add the layout switch")],
				[edit(2, [summary("/work/agentpulse/src/web/lib/ui-variant.ts")])],
			),
		);
		const state: FileChangesState = { ...INITIAL_STATE, phase: "ready", list };
		check(
			"session-changes-body",
			createElement(ChangesView, {
				state,
				actions: {} as FileChangesActions,
				subject: { agentType: "claude_code", managed: false, fork: false },
				cwd: "/work/agentpulse",
				announce: noop,
			}),
			"/sessions/s-working",
		);
		expect(detailEdit).toBeDefined();
		expect(COPY.end.length).toBeGreaterThan(0);
	});
});

describe("ALLOWED_CLASSIC_DELTAS registry", () => {
	test("ids are unique and every delta names an existing golden", () => {
		const ids = ALLOWED_CLASSIC_DELTAS.map((d) => d.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const delta of ALLOWED_CLASSIC_DELTAS) expect(hasGolden(delta.golden)).toBe(true);
	});
});

describe("goldens are machine-independent", () => {
	test("no golden holds an absolute path from the machine that wrote it", async () => {
		const { readdirSync, readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const dir = join(import.meta.dir, "..", "test-utils", "goldens");
		const files = readdirSync(dir).filter((f) => f.endsWith(".html"));
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			const text = readFileSync(join(dir, file), "utf8");
			for (const marker of ["/Users/", "/home/", "/private/", "C:\\"]) {
				expect({ file, marker, found: text.includes(marker) }).toEqual({
					file,
					marker,
					found: false,
				});
			}
		}
	});

	test("readable() replaces the repository root (positive control)", async () => {
		const { join } = await import("node:path");
		const root = join(import.meta.dir, "..", "..", "..");
		expect(readable(`<img src="${root}/src/a.svg"/>`)).toContain('src="<root>/src/a.svg"');
	});
});
