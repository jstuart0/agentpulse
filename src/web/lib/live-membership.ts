import type { Session } from "../../shared/types.js";
import { hostVerdict } from "./host-scope.js";
import { type DashboardScope, OWNER_ALL, hasOwnerInfo, matchesOwnerScope } from "./owner-scope.js";

/** `unknown`: the row doesn't say enough to judge (an older server), so a view keeps what it shows and lets the next read decide. */
export type Membership = "in" | "out" | "unknown";

/**
 * Whether a live row still belongs in the view for the owner and machine scope. One verdict from the shared
 * predicates, so a list that follows the dashboard can't drift from the dashboard's own socket filter.
 */
export function liveMembership(
	scope: DashboardScope,
	viewerUserId: string | null,
): (session: Session) => Membership {
	return (session) => {
		const host = hostVerdict(session, scope.host ?? "");
		if (host === "out") return "out";
		const owner: Membership =
			scope.owner === OWNER_ALL
				? "in"
				: hasOwnerInfo(session)
					? matchesOwnerScope(session, scope.owner, viewerUserId)
						? "in"
						: "out"
					: "unknown";
		if (owner === "out") return "out";
		return host === "unknown" || owner === "unknown" ? "unknown" : "in";
	};
}
