import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ReactNode, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { AiPage } from "../lib/ai-gate.js";
import { resetAiStatusStore, useAiStatusStore } from "../stores/ai-status-store.js";
import { useLabsStore } from "../stores/labs-store.js";
import { useUserStore } from "../stores/user-store.js";
import { followLiveState } from "../test-utils/live-stores.js";
import { AiGatedPage } from "./AiGatedPage.js";

const PAGES: AiPage[] = ["ask", "inbox", "digest", "analysis"];
let undo: () => void;
beforeEach(() => {
	undo = followLiveState(useUserStore, useLabsStore, useAiStatusStore);
	useUserStore.setState({ mode: "solo", effectiveRole: "admin" } as never);
	useLabsStore.setState({ flags: null });
});
afterEach(() => {
	undo();
	resetAiStatusStore();
});

function setStatus(build: boolean, runtime: boolean, killSwitch: boolean) {
	useAiStatusStore.setState({
		status: { build, runtime, killSwitch, active: build && runtime && !killSwitch },
		loadState: "loaded",
	});
}

const Gated = AiGatedPage as unknown as (p: Record<string, unknown>) => ReactNode;

function render(page: AiPage) {
	return renderToStaticMarkup(
		createElement(
			MemoryRouter,
			null,
			createElement(Gated, {
				page,
				title: "Title",
				onRetry: () => {},
				// biome-ignore lint/correctness/noChildrenProp: a render prop, typed loosely above
				children: ({ interactive }: { interactive: boolean }) =>
					createElement(
						"div",
						{ id: "content" },
						interactive ? "[composer-or-form]" : "[no-composer]",
					),
			}),
		),
	);
}

describe("AiGatedPage", () => {
	test("AI on, or status unknown: the page renders as it always did", () => {
		for (const page of PAGES) {
			expect(render(page)).toContain("[composer-or-form]");
			setStatus(true, true, false);
			const html = render(page);
			expect(html).toContain("[composer-or-form]");
			expect(html).not.toContain("not set up");
			resetAiStatusStore();
		}
	});

	test("not built, every page: the notice replaces the page, names both variables, links docs", () => {
		setStatus(false, false, false);
		for (const page of PAGES) {
			const html = render(page);
			expect(html).not.toContain("#content");
			expect(html).not.toContain("[composer-or-form]");
			expect(html).toContain("AI isn&#x27;t set up on this server.");
			expect(html).toContain("AGENTPULSE_AI_ENABLED=true");
			expect(html).toContain("AGENTPULSE_SECRETS_KEY");
			expect(html).toContain('href="https://github.com/jstuart0/agentpulse#ai-labs-experimental"');
			expect(html).not.toContain("ai_disabled");
		}
	});

	test("off: an admin gets the Settings link, a team member is told to ask an admin", () => {
		setStatus(true, false, false);
		for (const page of PAGES) {
			useUserStore.setState({ mode: "solo", effectiveRole: "admin" } as never);
			expect(render(page)).toContain('href="/settings?panel=ai"');
			useUserStore.setState({ mode: "team", effectiveRole: "member" } as never);
			const member = render(page);
			expect(member).toContain("Ask an admin to turn it on");
			expect(member).not.toContain("/settings?panel=");
		}
	});

	test("off with the AI panel gated by Labs: the link goes to Labs first", () => {
		setStatus(true, false, false);
		useLabsStore.setState({ flags: { aiSettingsPanel: false } as never });
		expect(render("inbox")).toContain('href="/settings?panel=labs"');
	});

	test("paused: Ask is replaced; Inbox, Digest and Analysis keep their content, lose the composer, and get a Retry strip", () => {
		setStatus(true, true, true);
		const ask = render("ask");
		expect(ask).toContain("Ask is paused; your conversations come back when it resumes.");
		expect(ask).not.toContain("[composer-or-form]");
		expect(ask).not.toContain("[no-composer]");
		expect(ask).toContain(">Retry<");
		for (const page of ["inbox", "digest", "analysis"] as const) {
			const html = render(page);
			expect(html).toContain("[no-composer]");
			expect(html).not.toContain("[composer-or-form]");
			expect(html).toContain("New AI work is paused.");
			expect(html).toContain(">Retry<");
		}
	});

	test("Ask's Labs flag off: the Labs guidance, with a link for an admin", () => {
		setStatus(true, true, false);
		useLabsStore.setState({ flags: { askAssistant: false } as never });
		const html = render("ask");
		expect(html).toContain("Ask is switched off in Labs.");
		expect(html).toContain('href="/settings?panel=labs"');
		expect(html).not.toContain("[composer-or-form]");
		// the flag belongs to Ask: the other pages are unaffected by it
		expect(render("inbox")).toContain("[composer-or-form]");
	});

	test("recovery: paused, then resumed, shows the page again", () => {
		setStatus(true, true, true);
		expect(render("analysis")).toContain("[no-composer]");
		setStatus(true, true, false);
		const html = render("analysis");
		expect(html).toContain("[composer-or-form]");
		expect(html).not.toContain("paused");
	});
});
