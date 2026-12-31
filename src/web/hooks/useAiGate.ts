import { useEffect } from "react";
import { type AiGate, type AiPage, aiGate } from "../lib/ai-gate.js";
import { useAiStatusStore } from "../stores/ai-status-store.js";
import { useLabsStore } from "../stores/labs-store.js";
import { useOwnershipUi } from "./useOwnershipUi.js";

/** Asking again means asking both: the status (is AI back) and the page's own data. Neither waits on the other. */
export async function retryAiGate(
	refresh: () => Promise<unknown>,
	reload: () => void | Promise<void>,
) {
	reload();
	try {
		await refresh();
	} catch {
		// the store records it; the gate then stays what it was
	}
}

/** The AI gate for a page, from the shared AI status (loaded once for the app) and the viewer's role. */
export function useAiGate(page: AiPage): { gate: AiGate; retry: (reload: () => void) => void } {
	const status = useAiStatusStore((s) => s.status);
	const loadState = useAiStatusStore((s) => s.loadState);
	const load = useAiStatusStore((s) => s.load);
	const refresh = useAiStatusStore((s) => s.refresh);
	const askOn = useLabsStore((s) => s.isEnabled("askAssistant"));
	const aiPanelVisible = useLabsStore((s) => s.isEnabled("aiSettingsPanel"));
	const ui = useOwnershipUi();
	useEffect(() => {
		void load();
	}, [load]);
	const gate = aiGate({
		status,
		canTurnOn: !ui.adminSettingsLocked,
		labsOn: page === "ask" ? askOn : true,
		aiPanelVisible,
		statusFailed: loadState === "error",
	});
	return { gate, retry: (reload) => void retryAiGate(refresh, reload) };
}
