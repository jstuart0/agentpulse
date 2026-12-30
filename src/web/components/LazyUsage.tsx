import { Suspense, lazy } from "react";
import type { Session } from "../../shared/types.js";
import type { DashboardScope } from "../lib/owner-scope.js";

const parts = () => import("./UsageOverview.js");
const Overview = lazy(parts);
const Chip = lazy(() => parts().then((m) => ({ default: m.SessionUsageChip })));

/** The dashboard's usage parts load on demand so the dashboard chunk stays small (AGEN-164). */
export function LazyUsageOverview(props: {
	scope: DashboardScope;
	viewerUserId: string | null;
	embedded?: boolean;
}) {
	return (
		<Suspense fallback={null}>
			<Overview {...props} />
		</Suspense>
	);
}

export function LazyUsageChip({ usage }: { usage: NonNullable<Session["usage"]> }) {
	return (
		<Suspense fallback={null}>
			<Chip usage={usage} />
		</Suspense>
	);
}
