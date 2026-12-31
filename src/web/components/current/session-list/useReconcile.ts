import { useEffect, useRef } from "react";
import { useConnectionStore } from "../../../stores/connection-store.js";

/** Reconcile every read this often while the page is visible, socket up or not: nothing broadcasts a deletion. */
export const RECONCILE_MS = 60_000;
/** While the socket is down, ask this often. */
export const POLL_MS = 30_000;

const visible = () => typeof document === "undefined" || !document.hidden;

/**
 * Calls `refresh` every minute while the page is visible (every 30 s while the socket is down), when the page
 * becomes visible again, and after a reconnect, which may have missed events. Idle while `active` is false.
 */
export function useReconcile(active: boolean, refresh: () => void): void {
	const wsState = useConnectionStore((s) => s.wsState);
	const lastConnectedAt = useConnectionStore((s) => s.lastConnectedAt);
	const latest = useRef(refresh);
	latest.current = refresh;

	const seenConnect = useRef(lastConnectedAt);
	useEffect(() => {
		if (seenConnect.current === lastConnectedAt) return;
		seenConnect.current = lastConnectedAt;
		if (active) latest.current();
	}, [lastConnectedAt, active]);

	useEffect(() => {
		if (!active) return;
		const every = wsState === "connected" ? RECONCILE_MS : POLL_MS;
		const id = setInterval(() => {
			if (visible()) latest.current();
		}, every);
		const onVisible = () => {
			if (visible()) latest.current();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(id);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [active, wsState]);
}
