import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { Session } from "../../../../shared/types.js";
import type { SessionHeaderProps } from "../SessionHeader.js";
import { CurrentSessionHeader, type HeaderView } from "./CurrentSessionHeader.js";

const SESSION = {
	sessionId: "s-1",
	agentType: "claude_code",
	status: "active",
	isWorking: true,
	isArchived: false,
	totalToolUses: 42,
	startedAt: "2026-10-04T10:00:00.000Z",
	metadata: {},
	managedSession: null,
} as unknown as Session;

const VIEW: HeaderView = {
	operationalStatus: "working",
	canStop: true,
	forkSession: false,
	canRename: true,
	hostLabel: null,
	linkedProjectName: null,
	stopBlockedReason: null,
	stopDisabled: false,
	summaryAvailable: true,
	aiTabEnabled: true,
	instructionsLabel: "CLAUDE.md",
	toolsOffReason: null,
};

function render(over: Record<string, unknown> = {}, view: Partial<HeaderView> = {}) {
	return renderToStaticMarkup(
		<MemoryRouter>
			<CurrentSessionHeader
				{...({
					session: SESSION,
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
					view: { ...VIEW, ...view },
					...over,
				} as unknown as SessionHeaderProps & { view: HeaderView })}
			/>
		</MemoryRouter>,
	);
}

describe("CurrentSessionHeader (H1)", () => {
	const html = render();
	test("one tab bar, the state said once, no tool count in the header", () => {
		expect(html.match(/role="tablist"/g)).toHaveLength(1);
		expect(html).toContain('aria-label="Session sections"');
		expect(html).not.toContain("42 tool");
		expect(html).toContain('data-layout="current"');
	});
	test("the Activity toolbar is under the tab bar on Activity, with the views as pressed buttons", () => {
		expect(html).toContain("data-activity-toolbar");
		expect(html).toMatch(/aria-pressed="true"[^>]*>Progress</);
		expect(html).toContain("More views");
		expect(html).toContain("Filters");
	});
	test("other tabs have no toolbar", () => {
		expect(render({ workspaceTab: "overview" })).not.toContain("data-activity-toolbar");
	});
	test("a person who can stop sees Stop; a fork says End session", () => {
		expect(html).toContain(">Stop<");
		expect(render({}, { forkSession: true })).toContain("End session");
		expect(render({}, { canStop: false })).not.toContain(">Stop<");
	});
	test("a continued session says why tools are off, in place of the hidden-rows count", () => {
		expect(
			render({}, { toolsOffReason: "Tool calls aren't shown for a continued session." }),
		).toContain("aren&#x27;t shown");
	});
	test("every control has a 44px/32px target", () => {
		for (const m of html.matchAll(/<button[^>]*>/g)) {
			expect(m[0], m[0]).toMatch(/min-h-11|min-h-\[44px\]/);
		}
	});
});

describe("phone header height and popup semantics (Phase 2 review findings 1 and 3)", () => {
	const html = render();
	test("the agent badge shows from md up only (it is on Overview), so the badges don't wrap on a phone", () => {
		expect(html).toContain('<span class="hidden md:inline-flex">');
	});
	test("Filters shares the view row: it comes before any hidden-rows line, with its words screen-reader-only on a phone", () => {
		expect(html).toContain('<span class="sr-only md:not-sr-only">Filters</span>');
		const toolbar = html.slice(html.indexOf("data-activity-toolbar"));
		expect(toolbar.indexOf("Filters")).toBeGreaterThan(toolbar.indexOf("More views"));
	});
	test("no popup claims to be an ARIA menu: they are disclosures with aria-expanded", () => {
		expect(html).not.toContain('role="menu');
		expect(html).not.toContain("aria-haspopup");
		expect(html).toContain('aria-expanded="false"');
	});
});

describe("the acknowledge button across the auto-acknowledge (M8)", () => {
	const seen = { kind: "mark_seen", forOwnerName: null, onClick: () => {} };
	const unseen = { kind: "mark_unseen", forOwnerName: null, onClick: () => {} };

	test("while the page is about to mark it seen, there is no Mark as seen button to click", () => {
		const html = render({ ackAction: seen, autoAckArmed: true });
		expect(html).not.toContain("Mark as seen");
	});

	test("after it ran the header offers Mark as unseen; after Undo, Mark as seen is back", () => {
		expect(render({ ackAction: unseen, autoAcknowledged: true })).toContain("Mark as unseen");
		expect(render({ ackAction: seen, autoAcknowledged: false, autoAckArmed: false })).toContain(
			"Mark as seen",
		);
	});

	test("a viewer who can't be auto-acknowledged still gets the button", () => {
		expect(render({ ackAction: seen })).toContain("Mark as seen");
	});
});
