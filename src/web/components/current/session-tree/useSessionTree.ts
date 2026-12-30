import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useDefaultOwnerScope } from "../../../hooks/useDefaultOwnerScope.js";
import { useHostScope } from "../../../hooks/useHostScope.js";
import { api, request } from "../../../lib/api.js";
import { liveMembership } from "../../../lib/live-membership.js";
import { requestKey } from "../../../lib/live-request.js";
import type { DashboardScope } from "../../../lib/owner-scope.js";
import { scopedQuery } from "../../../lib/scoped-query.js";
import { onSessionsGone } from "../../../stores/forget-gone-sessions.js";
import { onLiveSessionRow } from "../../../stores/session-store.js";
import { useUiPrefsStore } from "../../../stores/ui-prefs-store.js";
import { useUserStore } from "../../../stores/user-store.js";
import { useReconcile } from "../session-list/useReconcile.js";
import { assertEchoes } from "../session-list/useSessionList.js";
import { readExpanded, writeExpanded } from "./list-mode.js";
import {
	type SessionTreeController,
	type TreeLoaders,
	type TreeSnapshot,
	createSessionTreeController,
} from "./session-tree-controller.js";
import { NODE_LIMIT, type ProjectRef } from "./session-tree-model.js";

/** The tree's two kinds of read: the project list, and one project's recent sessions under the shared scope, each echo-checked. */
export function buildTreeLoaders(scope: DashboardScope, viewerUserId: string | null): TreeLoaders {
	return {
		projects: async () => {
			const res = await request<{ projects: ProjectRef[] }>("/projects/summary");
			return res.projects.map(({ id, name }) => ({ id, name }));
		},
		node: async (projectId) => {
			const res = await api.getSessions(
				scopedQuery(scope, { view: "card", projectId, limit: NODE_LIMIT }),
			);
			assertEchoes(scope, viewerUserId, res);
			return { rows: res.sessions, total: res.total };
		},
	};
}

/**
 * Drives the tree controller from the dashboard's scope and the viewer. `active` is false while the list is
 * closed: nothing is asked then. The open nodes are read from, and written to, the viewer's own stored list.
 */
export function useSessionTree(active: boolean): {
	snapshot: TreeSnapshot;
	controller: SessionTreeController;
} {
	const { owner, resolved: ownerResolved } = useDefaultOwnerScope();
	const { host, resolved: hostResolved } = useHostScope();
	const showScratch = useUiPrefsStore((s) => s.showScratch);
	const viewerUserId = useUserStore((s) => s.userId);

	const controllerRef = useRef<SessionTreeController | null>(null);
	if (controllerRef.current === null) controllerRef.current = createSessionTreeController();
	const controller = controllerRef.current;
	const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

	const scope = useMemo<DashboardScope | null>(
		() => (ownerResolved && hostResolved ? { owner, excludeScratch: !showScratch, host } : null),
		[ownerResolved, hostResolved, owner, showScratch, host],
	);
	const key = useMemo(
		() => (scope && active ? requestKey(scope, viewerUserId ?? "", "tree") : null),
		[scope, active, viewerUserId],
	);

	const writingFor = useRef<string | null | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for scope and viewer together.
	useEffect(() => {
		writingFor.current = viewerUserId;
		controller.setKey(
			key,
			key && scope ? buildTreeLoaders(scope, viewerUserId) : null,
			readExpanded(viewerUserId),
			scope ? liveMembership(scope, viewerUserId) : undefined,
		);
	}, [controller, key]);

	// Every change of the open nodes is written down for the viewer they belong to.
	useEffect(() => {
		let last = controller.getSnapshot().expanded;
		return controller.subscribe(() => {
			const next = controller.getSnapshot().expanded;
			if (next === last) return;
			last = next;
			if (writingFor.current !== undefined) writeExpanded(writingFor.current, next);
		});
	}, [controller]);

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

	useReconcile(active && key !== null, () => controller.refresh());

	return { snapshot, controller };
}
