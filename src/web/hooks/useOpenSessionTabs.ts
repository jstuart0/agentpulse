import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTabsStore } from "../stores/tabs-store.js";

/** The open sessions, which one the page shows, and closing one (the shown one moves to its neighbour, or home). Both layouts' strips use it. */
export function useOpenSessionTabs() {
	const tabs = useTabsStore((s) => s.tabs);
	const close = useTabsStore((s) => s.close);
	const location = useLocation();
	const navigate = useNavigate();
	const currentSessionId = location.pathname.startsWith("/sessions/")
		? decodeURIComponent(location.pathname.slice("/sessions/".length).split("/")[0] ?? "")
		: null;

	const closeTab = useCallback(
		(sessionId: string) => {
			const closingIndex = tabs.findIndex((t) => t.sessionId === sessionId);
			const wasActive = sessionId === currentSessionId;
			close(sessionId);
			if (!wasActive) return;
			const remaining = tabs.filter((t) => t.sessionId !== sessionId);
			if (remaining.length === 0) {
				navigate("/");
			} else {
				const nextTab = remaining[closingIndex] ?? remaining[closingIndex - 1] ?? remaining[0];
				navigate(`/sessions/${nextTab.sessionId}`);
			}
		},
		[tabs, close, currentSessionId, navigate],
	);
	return { tabs, currentSessionId, closeTab };
}
