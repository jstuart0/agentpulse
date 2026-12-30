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
}

export type AiGate =
	| { kind: "unknown" }
	| { kind: "ready" }
	| { kind: "not_built" }
	| { kind: "off"; canTurnOn: boolean; settingsPath: string }
	| { kind: "paused"; canTurnOn: boolean; settingsPath: string }
	| { kind: "labs_off"; canTurnOn: boolean };

export const SETTINGS_AI_PATH = "/settings?panel=ai";
export const SETTINGS_LABS_PATH = "/settings?panel=labs";
export const AI_DOCS_URL = "https://github.com/jstuart0/agentpulse#ai-labs-experimental";

export function aiGate(input: AiGateInput): AiGate {
	const { status } = input;
	if (!status) return { kind: "unknown" };
	if (!status.build) return { kind: "not_built" };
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

/** Ask has nothing stored it can show while paused (its thread reads are gated); the others keep their stored content. */
export function aiPageView(page: AiPage, gate: AiGate): AiPageView {
	switch (gate.kind) {
		case "unknown":
		case "ready":
			return { content: true, interactive: true, banner: false };
		case "paused":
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

/** The words for a gate, or null when there is nothing to say. */
export function aiNotice(page: AiPage, gate: AiGate): AiNotice | null {
	const purpose = AI_PAGE_PURPOSE[page];
	switch (gate.kind) {
		case "unknown":
		case "ready":
			return null;
		case "not_built":
			return {
				title: "AI isn't set up on this server.",
				body: `${purpose} To use it, set AGENTPULSE_AI_ENABLED=true and AGENTPULSE_SECRETS_KEY where AgentPulse runs, then restart it.`,
				docs: { label: "How to set up AI", href: AI_DOCS_URL },
			};
		case "off":
			return gate.canTurnOn
				? {
						title: "AI is turned off.",
						body: `${purpose} Turn AI on in Settings to use it.`,
						action: { label: "Open Settings", to: gate.settingsPath },
					}
				: {
						title: "AI is turned off.",
						body: `${purpose} Ask an admin to turn it on.`,
					};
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
							? "AI was paused with the kill switch. Resume it in Settings."
							: "AI was paused by an admin.",
						action: gate.canTurnOn ? { label: "Open Settings", to: gate.settingsPath } : undefined,
						retry: true,
					}
				: {
						title: "New AI work is paused.",
						body: "What was stored before the pause is still shown. New items appear when AI resumes.",
						action: gate.canTurnOn ? { label: "Open Settings", to: gate.settingsPath } : undefined,
						retry: true,
					};
	}
}
