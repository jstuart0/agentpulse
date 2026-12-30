import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useDefaultOwnerScope } from "../../../hooks/useDefaultOwnerScope.js";
import { useHostScope } from "../../../hooks/useHostScope.js";
import { api } from "../../../lib/api.js";
import { assertHostEchoMatches } from "../../../lib/host-scope.js";
import { liveMembership } from "../../../lib/live-membership.js";
import { requestKey } from "../../../lib/live-request.js";
import {
	type DashboardScope,
	OWNER_ALL,
	ScopeMismatchError,
	assertEchoMatches,
} from "../../../lib/owner-scope.js";
import { type SessionFilters, scopedQuery } from "../../../lib/scoped-query.js";
import { SEARCH_DEBOUNCE_MS } from "../../../pages/dashboard-view-state.js";
import { useConnectionStore } from "../../../stores/connection-store.js";
import { useDashboardScopeStore } from "../../../stores/dashboard-scope-store.js";
import { onSessionsGone } from "../../../stores/forget-gone-sessions.js";
import { onLiveSessionRow } from "../../../stores/session-store.js";
import { useUiPrefsStore } from "../../../stores/ui-prefs-store.js";
import { useUserStore } from "../../../stores/user-store.js";
import {
	type Fetchers,
	type ListSnapshot,
	type SessionListController,
	createSessionListController,
} from "./session-list-controller.js";
import { ERROR_LIMIT, RECENT_LIMIT, WAITING_LIMIT } from "./session-list-model.js";
import { useDebouncedValue } from "./useDebouncedValue.js";

/** Reconcile every read this often while the page is visible, socket up or not: nothing broadcasts a deletion. */
export const RECONCILE_MS = 60_000;
/** While the socket is down, ask this often. */
export const POLL_MS = 30_000;

/** The list's own rule on top of the shared check: a missing owner echo is refused when an owner scope was asked for. */
export function assertEchoes(
	scope: DashboardScope,
	viewerUserId: string | null,
	res: { ownerScope?: unknown; hostFilter?: unknown },
): void {
	if (scope.owner !== OWNER_ALL && res.ownerScope === undefined) throw new ScopeMismatchError();
	assertEchoMatches(scope.owner, viewerUserId, res.ownerScope);
	assertHostEchoMatches(scope.host, res.hostFilter);
}

/** The four reads for one scope and search, each checked against the echo of what was asked. */
export function buildFetchers(
	scope: DashboardScope,
	viewerUserId: string | null,
	q: string,
): Fetchers {
	const list = async (filters: SessionFilters) => {
		const res = await api.getSessions(scopedQuery(scope, { view: "card", q, ...filters }));
		assertEchoes(scope, viewerUserId, res);
		return res.sessions;
	};
	return {
		waiting: () => list({ operational: "waiting", limit: WAITING_LIMIT }),
		error: () => list({ operational: "error", limit: ERROR_LIMIT }),
		recent: () => list({ limit: RECENT_LIMIT }),
		stats: async () => {
			const res = await api.getStats(scopedQuery(scope));
			assertEchoes(scope, viewerUserId, res);
			return { truncated: res.truncated === true };
		},
	};
}

const visible = () => typeof document === "undefined" || !document.hidden;

/**
 * Drives the list controller from the dashboard's scope, the viewer and the (debounced) search. `active` is
 * false while the list is closed: nothing is asked then.
 */
export function useSessionList(active: boolean): {
	snapshot: ListSnapshot;
	controller: SessionListController;
	scope: DashboardScope | null;
	search: string;
} {
	const { owner, resolved: ownerResolved } = useDefaultOwnerScope();
	const { host, resolved: hostResolved } = useHostScope();
	const showScratch = useUiPrefsStore((s) => s.showScratch);
	const viewerUserId = useUserStore((s) => s.userId);
	const typed = useDashboardScopeStore((s) => s.search);
	const search = useDebouncedValue(typed.trim(), SEARCH_DEBOUNCE_MS);
	const wsState = useConnectionStore((s) => s.wsState);
	const lastConnectedAt = useConnectionStore((s) => s.lastConnectedAt);

	const controllerRef = useRef<SessionListController | null>(null);
	if (controllerRef.current === null) controllerRef.current = createSessionListController();
	const controller = controllerRef.current;
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

	const scope = useMemo<DashboardScope | null>(
		() => (ownerResolved && hostResolved ? { owner, excludeScratch: !showScratch, host } : null),
		[ownerResolved, hostResolved, owner, showScratch, host],
	);
	const key = useMemo(
		() => (scope && active ? requestKey(scope, viewerUserId ?? "", search) : null),
		[scope, active, viewerUserId, search],
	);

	// The key is the whole identity; the fetchers are rebuilt from the same inputs, so a stale closure can't outlive it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for scope, viewer and search together.
	useEffect(() => {
		controller.setKey(
			key,
			key && scope ? buildFetchers(scope, viewerUserId, search) : null,
			scope ? { membership: liveMembership(scope, viewerUserId), searching: search !== "" } : {},
		);
	}, [controller, key]);

	useEffect(() => {
		if (!active) return;
		const offLive = onLiveSessionRow((row) => controller.applyLive(row));
		const offGone = onSessionsGone((ids) => {
			for (const id of ids) controller.forget(id);
		});
		return () => {
			offLive();
			offGone();
		};
	}, [controller, active]);

	// A reconnect may have missed events: read again.
	const seenConnect = useRef(lastConnectedAt);
	useEffect(() => {
		if (seenConnect.current === lastConnectedAt) return;
		seenConnect.current = lastConnectedAt;
		if (active && key) controller.refresh();
	}, [controller, lastConnectedAt, active, key]);

	useEffect(() => {
		if (!active || !key) return;
		const every = wsState === "connected" ? RECONCILE_MS : POLL_MS;
		const id = setInterval(() => {
			if (visible()) controller.refresh();
		}, every);
		const onVisible = () => {
			if (visible()) controller.refresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(id);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [controller, active, key, wsState]);

	return { snapshot, controller, scope, search };
}
