import { useCallback, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { PROJECT_PARAM, parseProjectParam, withoutProjectParam } from "../lib/project-filter.js";
import { useProjectsStore } from "../stores/projects-store.js";

/** The dashboard's project filter, read from the URL. `name` is null until the project list has loaded (or when the id names no project). */
export function useProjectFilter(): {
	projectId: string | null;
	name: string | null;
	clear: () => void;
} {
	const [params, setParams] = useSearchParams();
	const projectId = parseProjectParam(params.get(PROJECT_PARAM));
	const loaded = useProjectsStore((s) => s.loaded);
	const load = useProjectsStore((s) => s.load);
	const name = useProjectsStore((s) =>
		projectId ? (s.projects.find((p) => p.id === projectId)?.name ?? null) : null,
	);
	useEffect(() => {
		if (projectId && !loaded) void load();
	}, [projectId, loaded, load]);
	const clear = useCallback(
		() => setParams((prev) => withoutProjectParam(prev), { replace: true }),
		[setParams],
	);
	return { projectId, name, clear };
}
