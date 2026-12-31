/**
 * What an AI page shows when AI isn't available (UI usability audit H5). Pure: the page hands in what the two
 * status reads said, and gets back a state, the words for it and what the page may still draw.
 *
 * Sources: `GET /ai/status` (`build`, `runtime`, `killSwitch`; the same answer `GET /capabilities` `ai` carries,
 * and the one the app already loads). A failed read is "unknown" and the page behaves as it always did: no
 * error body is ever parsed (Ask's gate answers prose, not a code).
 */
export type AiPage = "ask" | "inbox" | "digest" | "analysis";

export interface AiGateInput {
	status: { build: boolean; runtime: boolean; killSwitch: boolean } | null;
	/** May this viewer turn AI on (an admin; everyone in solo mode). */
	canTurnOn: boolean;
	/** The page's own Labs flag (only Ask has one that matters here); true when there is none. */
	labsOn: boolean;
	/** Whether Settings shows the AI panel; when it doesn't, the way there is Labs first. */
	aiPanelVisible: boolean;
	/** The status read failed and nothing is held: the page can't tell whether AI is on. */
	statusFailed?: boolean;
}

export type AiGate =
	| { kind: "unknown" }
	| { kind: "unavailable" }
	| { kind: "ready" }
	| { kind: "not_built"; canTurnOn: boolean }
	| { kind: "off"; canTurnOn: boolean; settingsPath: string }
	| { kind: "paused"; canTurnOn: boolean; settingsPath: string }
	| { kind: "labs_off"; canTurnOn: boolean };

export const SETTINGS_AI_PATH = "/settings?panel=ai";
export const SETTINGS_LABS_PATH = "/settings?panel=labs";
/** Why an answer button is disabled while AI is paused or off (the item stays readable). */
export const AI_ANSWER_UNAVAILABLE =
	"AI is paused or turned off, so this can't be answered right now. You can still snooze it.";
export const AI_DOCS_URL = "https://github.com/jstuart0/agentpulse#ai-labs-experimental";

export function aiGate(input: AiGateInput): AiGate {
	const { status } = input;
	if (!status) return { kind: input.statusFailed ? "unavailable" : "unknown" };
	if (!status.build) return { kind: "not_built", canTurnOn: input.canTurnOn };
	const settingsPath = input.aiPanelVisible ? SETTINGS_AI_PATH : SETTINGS_LABS_PATH;
	if (!status.runtime) return { kind: "off", canTurnOn: input.canTurnOn, settingsPath };
	if (!input.labsOn) return { kind: "labs_off", canTurnOn: input.canTurnOn };
	if (status.killSwitch) return { kind: "paused", canTurnOn: input.canTurnOn, settingsPath };
	return { kind: "ready" };
}

export interface AiPageView {
	/** The page's own content (lists, threads, reports). False: the notice stands in for it. */
	content: boolean;
	/** Anything that starts AI work (Ask's composer, Analysis's form). */
	interactive: boolean;
	/** A strip above the content (paused, with Retry). */
	banner: boolean;
}

/**
 * While the status is unknown or unreadable nothing is drawn (a skeleton, or a "couldn't check" notice): a live
 * composer that may only fail is worse than a moment of waiting. Ask has nothing stored it can show while paused
 * or off (its thread reads are gated); the others keep their stored content, because their reads are build-only.
 */
export function aiPageView(page: AiPage, gate: AiGate): AiPageView {
	switch (gate.kind) {
		case "ready":
			return { content: true, interactive: true, banner: false };
		case "paused":
		case "off":
			return page === "ask"
				? { content: false, interactive: false, banner: false }
				: { content: true, interactive: false, banner: true };
		default:
			return { content: false, interactive: false, banner: false };
	}
}

export const AI_PAGE_PURPOSE: Record<AiPage, string> = {
	ask: "Ask answers questions about your sessions and can start new ones.",
	inbox: "The inbox collects AI work that needs you: approvals, stuck sessions and reports.",
	digest: "The digest summarizes the last 24 hours, grouped by repository.",
	analysis: "Analysis builds a report across several sessions.",
};

export interface AiNotice {
	title: string;
	body: string;
	/** An in-app link, when this viewer can act on it. */
	action?: { label: string; to: string };
	/** An external explanation. */
	docs?: { label: string; href: string };
	retry?: boolean;
}

function openAction(path: string): { label: string; to: string } {
	return path === SETTINGS_LABS_PATH
		? { label: "Open Labs", to: path }
		: { label: "Open Settings", to: path };
}

/** The words for a gate, or null when there is nothing to say. */
export function aiNotice(page: AiPage, gate: AiGate): AiNotice | null {
	const purpose = AI_PAGE_PURPOSE[page];
	switch (gate.kind) {
		case "unknown":
		case "ready":
			return null;
		case "unavailable":
			return {
				title: "Couldn't check whether AI is on.",
				body: `${purpose} Try again in a moment.`,
				retry: true,
			};
		case "not_built":
			return gate.canTurnOn
				? {
						title: "AI isn't set up on this server.",
						body: `${purpose} To use it, set AGENTPULSE_AI_ENABLED=true and AGENTPULSE_SECRETS_KEY where AgentPulse runs, then restart it.`,
						docs: { label: "How to set up AI", href: AI_DOCS_URL },
					}
				: {
						title: "AI isn't set up on this server.",
						body: `${purpose} Ask whoever runs this server to set it up.`,
						docs: { label: "How to set up AI", href: AI_DOCS_URL },
					};
		case "off": {
			const stored = page === "ask" ? "" : " What was stored before is still shown.";
			return gate.canTurnOn
				? {
						title: "AI is turned off.",
						body: `${purpose}${stored} ${gate.settingsPath === SETTINGS_LABS_PATH ? "Turn on the AI panel in Labs, then turn AI on." : "Turn AI on in Settings to use it."}`,
						action: openAction(gate.settingsPath),
					}
				: {
						title: "AI is turned off.",
						body: `${purpose}${stored} Ask an admin to turn it on.`,
					};
		}
		case "labs_off":
			return gate.canTurnOn
				? {
						title: "Ask is switched off in Labs.",
						body: `${purpose} Turn it on in Settings, under Labs.`,
						action: { label: "Open Labs", to: SETTINGS_LABS_PATH },
					}
				: {
						title: "Ask is switched off in Labs.",
						body: `${purpose} Ask an admin to turn it on in Settings, under Labs.`,
					};
		case "paused":
			return page === "ask"
				? {
						title: "Ask is paused; your conversations come back when it resumes.",
						body: gate.canTurnOn
							? gate.settingsPath === SETTINGS_LABS_PATH
								? "AI was paused with the kill switch. Turn on the AI panel in Labs, then resume AI."
								: "AI was paused with the kill switch. Resume it in Settings."
							: "AI was paused by an admin.",
						action: gate.canTurnOn ? openAction(gate.settingsPath) : undefined,
						retry: true,
					}
				: {
						title: "New AI work is paused.",
						body: "What was stored before the pause is still shown. New items appear when AI resumes.",
						action: gate.canTurnOn ? openAction(gate.settingsPath) : undefined,
						retry: true,
					};
	}
}
