import { useCallback, useEffect, useRef, useState } from "react";
import type { UsageAggregate } from "../../shared/types.js";
import { echoMatchesHost } from "../lib/host-scope.js";
import { type DashboardScope, echoMatchesRequest } from "../lib/owner-scope.js";
import { scopedQuery } from "../lib/scoped-query.js";
import { usageApi } from "../lib/usage-api.js";
export { default as SessionUsageChip } from "./SessionUsageChip.js";
import { formatCost, formatTokens } from "../lib/usage-format.js";

const POLL_BASE_MS = 120_000;
const POLL_JITTER_MS = 15_000;

/** Usage by model for the dashboard's scope, collapsed until asked for (AGEN-164). */
export default function UsageOverview({
	scope,
	viewerUserId,
	embedded = false,
}: {
	scope: DashboardScope;
	viewerUserId: string | null;
	/** Inside a panel that is already the "show usage" control: open, with a heading and no toggle of its own. */
	embedded?: boolean;
}) {
	const [toggled, setOpen] = useState(false);
	const open = embedded || toggled;
	const [data, setData] = useState<UsageAggregate | null>(null);
	const [error, setError] = useState<string | null>(null);
	const generation = useRef(0);

	const load = useCallback(async () => {
		const mine = ++generation.current;
		try {
			const answer = await usageApi.getUsageAggregate(scopedQuery(scope));
			if (mine !== generation.current) return;
			if (
				!echoMatchesRequest(scope.owner, viewerUserId, answer.ownerScope) ||
				!echoMatchesHost(scope.host, answer.hostFilter)
			) {
				setData(null);
				setError("Usage was for a different view. Reload to try again.");
				return;
			}
			setData(answer);
			setError(null);
		} catch {
			if (mine === generation.current) setError("Couldn't load usage.");
		}
	}, [scope, viewerUserId]);

	useEffect(() => {
		if (!open) return;
		setData(null);
		void load();
		let timer: ReturnType<typeof setTimeout>;
		const tick = () => {
			timer = setTimeout(
				() => {
					if (document.visibilityState === "visible") void load();
					tick();
				},
				POLL_BASE_MS + (Math.random() * 2 - 1) * POLL_JITTER_MS,
			);
		};
		tick();
		return () => {
			clearTimeout(timer);
			generation.current += 1;
		};
	}, [open, load]);

	return (
		<section aria-label="Usage" className="mb-3 text-xs">
			{embedded ? (
				<h3 className="font-medium text-muted-foreground">Token usage</h3>
			) : (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="min-h-[44px] rounded font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
				>
					{open ? "Hide usage" : "Show usage"}
				</button>
			)}
			{open && (
				<div className="mt-1">
					{error && <p className="text-hint">{error}</p>}
					{data?.degraded && <p className="text-hint">Usage totals are unavailable right now.</p>}
					{data && !data.degraded && (
						<>
							<p title="Sessions nobody owns count for every member, so a member's totals can include them.">
								{formatTokens(data.totals.totalTokens)} tokens across {data.totals.sessions}{" "}
								sessions,{" "}
								{formatCost(data.totals.estCostUsd, data.totals.costLowerBound) ?? "unpriced"}.
							</p>
							<p className="text-muted-foreground">
								Sessions active in the last 30 days (lifetime totals); updated a few minutes ago.
							</p>
							<ul className="mt-1 space-y-0.5">
								{[...data.byModel, ...(data.other ? [data.other] : [])].map((m) => (
									<li key={m.model} className="font-mono [overflow-wrap:anywhere]">
										{m.model}: {formatTokens(m.totalTokens)} ·{" "}
										{formatCost(m.estCostUsd, m.costLowerBound) ?? "unpriced"}
									</li>
								))}
							</ul>
							{data.totals.unpricedTokens > 0 && (
								<p className="mt-1 text-muted-foreground">
									{formatTokens(data.totals.unpricedTokens)} tokens have no published price and
									aren't in the cost.
								</p>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
}
