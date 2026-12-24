import type { SupervisorRecord } from "../../shared/types.js";
import { deriveRateLimitsView } from "./host-rate-limits-view.js";

function when(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** A host's Codex usage windows as its observer last saw them (AGEN-164). Numbers, not colour alone. */
export function HostRateLimits({
	supervisor,
	now,
}: { supervisor: Pick<SupervisorRecord, "codexRateLimits">; now?: number }) {
	const view = deriveRateLimitsView(supervisor.codexRateLimits, now ?? Date.now());
	if (!view) return null;
	return (
		<div className="mt-2 text-xs text-muted-foreground" data-host-rate-limits>
			<span className="font-medium text-foreground">Codex limits</span>
			<ul className="mt-0.5 space-y-0.5">
				{view.rows.map((r) => (
					<li key={r.label}>
						{r.label}: {r.percent}% used
						{r.resetsAt ? `, resets ${when(r.resetsAt)}` : ""}
					</li>
				))}
			</ul>
			{view.asOf && <p className="mt-0.5">As of {when(view.asOf)}.</p>}
		</div>
	);
}
