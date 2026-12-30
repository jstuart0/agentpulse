import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AI_ANSWER_UNAVAILABLE } from "../../lib/ai-gate.js";
import { ActionRequestCard } from "./ActionRequestCard.js";
import { HitlCard } from "./HitlCard.js";

const hitl = {
	kind: "hitl",
	id: "h1",
	sessionId: "s1",
	sessionName: "quiet-harbor",
	severity: "medium",
	decision: "approve",
	why: null,
	prompt: "run the tests",
	promptSha256: "abc",
	approvable: true,
	openedAt: "2026-12-30T10:00:00.000Z",
};
const action = {
	kind: "action_session_stop",
	id: "a1",
	severity: "medium",
	createdAt: "2026-12-30T10:00:00.000Z",
	sessionId: "s1",
	sessionName: "quiet-harbor",
	origin: "ask",
};

function markup(node: ReturnType<typeof createElement>) {
	return renderToStaticMarkup(createElement(MemoryRouter, null, node));
}
const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);

describe("inbox answer buttons while AI is paused or off (M-2)", () => {
	test("HitlCard: Approve and Decline are disabled and the reason is shown; with no reason they are live", () => {
		const off = markup(
			createElement(HitlCard, {
				item: hitl as never,
				onDecide: async () => {},
				disabledReason: AI_ANSWER_UNAVAILABLE,
			}),
		);
		const offButtons = buttons(off);
		expect(offButtons).toHaveLength(2);
		for (const b of offButtons) expect(b).toContain("disabled=");
		expect(off).toContain("can&#x27;t be answered right now");
		const live = markup(createElement(HitlCard, { item: hitl as never, onDecide: async () => {} }));
		for (const b of buttons(live)) expect(b).not.toContain("disabled=");
		expect(live).not.toContain("can&#x27;t be answered");
	});

	test("ActionRequestCard: both answers are disabled with the reason; live otherwise", () => {
		const off = markup(
			createElement(ActionRequestCard, {
				item: action as never,
				onDecide: async () => {},
				disabledReason: AI_ANSWER_UNAVAILABLE,
			}),
		);
		const offButtons = buttons(off);
		expect(offButtons.length).toBeGreaterThanOrEqual(2);
		for (const b of offButtons) expect(b).toContain("disabled=");
		expect(off).toContain("can&#x27;t be answered right now");
		const live = markup(
			createElement(ActionRequestCard, { item: action as never, onDecide: async () => {} }),
		);
		for (const b of buttons(live)) expect(b).not.toContain("disabled=");
	});
});
