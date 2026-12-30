import { useEffect, useRef } from "react";
import { COPY } from "./file-changes-view.js";

/**
 * AGEN-183: says aloud that a refresh is being held, or failed. The text is cleared when that ends, so the
 * same sentence is heard the next time.
 */
export function useRefreshAnnouncements(
	held: boolean,
	refreshFailed: boolean,
	announce: (text: string) => void,
) {
	useAnnounceWhile(held, COPY.newAvailable, announce);
	useAnnounceWhile(refreshFailed, COPY.refreshFailed, announce);
}

function useAnnounceWhile(on: boolean, text: string, announce: (text: string) => void) {
	const said = useRef(false);
	useEffect(() => {
		if (on === said.current) return;
		said.current = on;
		announce(on ? text : "");
	}, [on, text, announce]);
}
