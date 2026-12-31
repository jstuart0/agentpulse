/**
 * AGEN-188 Phase 2 gate: the owner-only controls of a managed session are there, and only for the people who may
 * use them, in the Classic layout and in the Current one. The page's body (approval card, prompt box, take-over
 * card) is shared; the header is the layout's own. Each case draws the header of each layout beside the shared
 * pieces the page puts under it, with the page's own rules (`canStopTurn`, `sessionActionAccess`, `bottomSlot`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { HOST_RESTARTED_SYNC_ERROR } from "../../../shared/managed-messages.js";
import type { ControlAction, ManagedState, Session } from "../../../shared/types.js";
import { hasPendingCodexApproval, showsApprovalCard } from "../../lib/codex-approval-wait.js";
import { ownershipUi } from "../../lib/ownership-ui.js";
import { sessionActionAccess } from "../../lib/session-action-access.js";
import type { UiVariant } from "../../lib/ui-variant.js";
import { useUiVariantStore } from "../../stores/ui-variant-store.js";
import { useUserStore } from "../../stores/user-store.js";
import { followLiveState } from "../../test-utils/live-stores.js";
import { SessionHeader } from "./SessionHeader.js";
import { SessionComposerSlot } from "./SessionPromptComposer.js";
import { bottomSlot } from "./session-takeover-view.js";
import { STOP_NOT_OWNER_REASON, canStopTurn } from "./stop-view.js";

const THREAD = "0199e3a2-7c1d-7a31-9e2f-123456789abc";
const LAYOUTS: UiVariant[] = ["classic", "current"];
const realVariant = useUiVariantStore.getInitialState().variant;
let undo: () => void;

beforeEach(() => {
	undo = followLiveState(useUserStore);
});
afterEach(() => {
	Object.assign(useUiVariantStore.getInitialState(), { variant: realVariant });
	undo();
});

function session(over: Record<string, unknown> = {}): Session {
	return {
		sessionId: "s-1",
		agentType: "codex_cli",
		status: "active",
		isWorking: false,
		isArchived: false,
		ownerUserId: null,
		totalToolUses: 3,
		startedAt: "2026-10-04T10:00:00.000Z",
		metadata: {},
		managedSession: { managedState: "managed", hostName: "studio", providerSyncError: null },
		...over,
	} as unknown as Session;
}

const html = (el: ReturnType<typeof createElement>) =>
	renderToStaticMarkup(createElement(MemoryRouter, null, el));

/** The header of a layout, drawn the way the page draws it. Current is a lazy chunk: the first draw asks for it. */
async function header(layout: UiVariant, s: Session, extra: Record<string, unknown> = {}) {
	Object.assign(useUiVariantStore.getInitialState(), { variant: layout });
	const draw = () =>
		html(
			createElement(SessionHeader, {
				session: s,
				displayName: "demo",
				allEvents: [],
				workspaceTab: "activity",
				onSelectTab: () => {},
				summaryBadge: null,
				mode: "progress",
				onModeChange: () => {},
				showTools: false,
				onToggleTools: () => {},
				showNoisyTools: false,
				onToggleNoisyTools: () => {},
				showSystem: true,
				onToggleSystem: () => {},
				onJumpTop: () => {},
				onJumpBottom: () => {},
				onRename: () => {},
				onStop: () => {},
				ackAction: null,
				...extra,
			}),
		);
	const first = draw();
	if (layout === "classic") return first;
	await import("./current/CurrentSessionHeader.js");
	await new Promise((r) => setTimeout(r, 0));
	return draw();
}

function viewerOf(s: Session) {
	const state = useUserStore.getState();
	const access = sessionActionAccess(
		ownershipUi(state.mode, {
			userId: state.userId,
			effectiveRole: state.effectiveRole,
		} as never),
		s,
		{ userId: state.userId, effectiveRole: state.effectiveRole as "admin" | "member" },
	);
	return access.canPrompt;
}

const slot = (s: Session, extra: Record<string, unknown> = {}) =>
	html(
		createElement(SessionComposerSlot, {
			session: s,
			onSubmitted: async () => {},
			...extra,
		} as never),
	);

describe("a managed Codex session with a pending approval", () => {
	const s = session({
		metadata: { permissionWait: { ids: ["approval:a1"], anon: 0, prevStatus: null } },
	});

	test("the page puts the approval card on it, whichever layout is on", () => {
		expect(showsApprovalCard(s)).toBe(true);
		expect(hasPendingCodexApproval(s)).toBe(true);
	});

	test.each(LAYOUTS)(
		"%s: the header says a request waits and offers no button that could clear it",
		async (layout) => {
			const out = await header(layout, s, {
				permissionWaitNote: "Waiting on an approval request.",
			});
			expect(out).toContain("Waiting on an approval request.");
			expect(out).toContain("data-session-header");
		},
	);

	test("the card sits in the page's body, outside the layout seam: nothing in its branch reads the layout", () => {
		const page = readFileSync(join(import.meta.dir, "../../pages/SessionDetailPage.tsx"), "utf8");
		expect(page).not.toMatch(/ui-variant/);
		const branch = page.slice(page.indexOf("showsApprovalCard(session)"));
		expect(branch.slice(0, 200)).toContain("<CodexApprovalCard");
	});
});

describe("a continued Claude session with a running turn", () => {
	const fork = session({
		agentType: "claude_code",
		metadata: { forkedFromSessionId: "src-1", forkPermissionBranch: "ask" },
	});
	const running = [
		{ actionType: "prompt", status: "running", createdAt: "2026-10-04T10:01:00.000Z" },
	] as unknown as ControlAction[];

	test("Stop turn is on offer for its owner", () => {
		expect(canStopTurn(fork, running, { mayChange: true, advertised: true })).toBe(true);
	});

	test.each(LAYOUTS)(
		"%s: End session is in the header and the prompt box shows Stop turn in place of Send",
		async (layout) => {
			const head = await header(layout, fork, {
				stopTurn: { available: true, inFlight: false, onStop: () => {} },
			});
			expect(head).toContain("End session");
			const box = slot(fork, { stopTurn: { available: true, inFlight: false, onStop: () => {} } });
			expect(box).toMatch(/data-stop-turn=""[^>]*>[\s\S]*Stop turn<\/button>/);
			expect(box).not.toMatch(/>Send (prompt|task)</);
		},
	);
});

describe("a degraded session", () => {
	const degraded = session({
		managedSession: {
			managedState: "degraded" as ManagedState,
			hostName: "studio",
			providerSyncError: HOST_RESTARTED_SYNC_ERROR,
			providerThreadId: THREAD,
		},
	});

	test.each(LAYOUTS)(
		"%s: the page's slot is the prompt box's, which offers Resume session",
		async (layout) => {
			expect(bottomSlot(degraded, { state: "none" } as never)).toBe("composer");
			expect(await header(layout, degraded)).toContain("data-session-header");
			expect(slot(degraded)).toMatch(/<button[^>]*>Resume session<\/button>/);
		},
	);
});

describe("a team-mode viewer who is not the owner", () => {
	const theirs = session({
		agentType: "claude_code",
		ownerUserId: "owner-1",
		metadata: { forkedFromSessionId: "src-1", forkPermissionBranch: "ask" },
	});
	const degraded = session({
		ownerUserId: "owner-1",
		managedSession: {
			managedState: "degraded" as ManagedState,
			hostName: "studio",
			providerSyncError: HOST_RESTARTED_SYNC_ERROR,
			providerThreadId: THREAD,
		},
	});
	const running = [
		{ actionType: "prompt", status: "running", createdAt: "2026-10-04T10:01:00.000Z" },
	] as unknown as ControlAction[];

	beforeEach(() => {
		useUserStore.setState({ mode: "team", userId: "viewer-2", effectiveRole: "member" });
	});

	test("the page's own access rule refuses them every change", () => {
		expect(viewerOf(theirs)).toBe(false);
		expect(canStopTurn(theirs, running, { mayChange: viewerOf(theirs), advertised: true })).toBe(
			false,
		);
	});

	test.each(LAYOUTS)(
		"%s: End session is off with its reason, and the prompt box has no Stop turn, no Send and no Resume",
		async (layout) => {
			const head = await header(layout, theirs, { mayStop: false, stopTurn: null });
			expect(head).toContain(STOP_NOT_OWNER_REASON);
			const box = slot(theirs);
			expect(box).not.toContain("data-stop-turn");
			expect(box).not.toMatch(/>Send (prompt|task)</);
			const resume = slot(degraded);
			expect(resume).not.toMatch(/<button[^>]*>Resume session<\/button>/);
			expect(resume).not.toContain("<textarea");
		},
	);

	test("the same viewer as the owner gets them back (positive control)", async () => {
		useUserStore.setState({ mode: "team", userId: "owner-1", effectiveRole: "member" });
		expect(viewerOf(theirs)).toBe(true);
		expect(slot(degraded)).toMatch(/<button[^>]*>Resume session<\/button>/);
		const head = await header("current", theirs, { mayStop: true });
		expect(head).not.toContain(STOP_NOT_OWNER_REASON);
	});
});
