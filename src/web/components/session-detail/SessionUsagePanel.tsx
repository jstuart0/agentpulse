import { useCallback, useEffect, useState } from "react";
import type { SessionUsageDetail } from "../../../shared/types.js";
import { usageApi } from "../../lib/usage-api.js";
import { formatCost, formatTokens } from "../../lib/usage-format.js";

const POLL_MS = 60_000;

const SOURCE_WORDS: Record<string, string> = {
	codex_observer: "Codex rollout file",
	codex_managed: "managed Codex",
	claude_stream: "continued session",
	claude_headless: "launched session",
	claude_relay: "Claude transcript",
};

/** Per-model usage of one session (AGEN-164). Estimates from token counts, never a bill. */
export function SessionUsagePanel({
	sessionId,
	teamMode,
	canReset,
}: { sessionId: string; teamMode: boolean; canReset: boolean }) {
	const [detail, setDetail] = useState<SessionUsageDetail | null>(null);
	const [failed, setFailed] = useState(false);
	const [confirming, setConfirming] = useState(false);

	const load = useCallback(async () => {
		try {
			setDetail(await usageApi.getSessionUsage(sessionId, { background: true }));
			setFailed(false);
		} catch {
			setFailed(true);
		}
	}, [sessionId]);

	useEffect(() => {
		void load();
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") void load();
		}, POLL_MS);
		return () => clearInterval(timer);
	}, [load]);

	async function reset() {
		try {
			await usageApi.resetSessionUsage(sessionId);
			setConfirming(false);
			await load();
		} catch {
			setFailed(true);
		}
	}

	if (!detail && !failed) return null;
	if (detail && detail.rows.length === 0) return null;
	const sources = detail
		? [...new Set(detail.rows.map((r) => SOURCE_WORDS[r.source] ?? r.source))]
		: [];
	return (
		<section aria-label="Token usage" className="border-b border-border px-4 py-3 text-xs md:px-6">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<h3 className="font-medium text-foreground">Usage</h3>
				{detail && (
					<span className="text-muted-foreground">
						{formatTokens(detail.summary.totalTokens)} tokens ·{" "}
						{formatCost(detail.summary.estCostUsd, detail.summary.costLowerBound) ?? "unpriced"}
					</span>
				)}
				{canReset && detail && !confirming && (
					<button
						type="button"
						onClick={() => setConfirming(true)}
						className="ml-auto min-h-[44px] rounded px-2 text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
					>
						Reset usage
					</button>
				)}
				{confirming && (
					<span className="ml-auto flex items-center gap-2">
						<span>Clear this session's usage numbers?</span>
						<button
							type="button"
							onClick={() => void reset()}
							className="min-h-[44px] rounded px-2 font-medium underline md:min-h-0"
						>
							Clear
						</button>
						<button
							type="button"
							onClick={() => setConfirming(false)}
							className="min-h-[44px] rounded px-2 underline md:min-h-0"
						>
							Keep
						</button>
					</span>
				)}
			</div>
			{failed && (
				<p className="mt-1 text-hint">Couldn't refresh usage. Showing what was last loaded.</p>
			)}
			{detail && (
				<div className="mt-2 overflow-x-auto">
					<table className="w-full min-w-[28rem] text-left">
						<caption className="sr-only">Tokens and estimated cost by model</caption>
						<thead className="text-muted-foreground">
							<tr>
								<th scope="col" className="pr-3 font-normal">
									Model
								</th>
								<th scope="col" className="pr-3 text-right font-normal">
									Input
								</th>
								<th scope="col" className="pr-3 text-right font-normal">
									Cached
								</th>
								<th scope="col" className="pr-3 text-right font-normal">
									Output
								</th>
								<th scope="col" className="text-right font-normal">
									Est. cost
								</th>
							</tr>
						</thead>
						<tbody>
							{detail.rows.map((r, i) => (
								// A model can have one row per process epoch, so model and source alone repeat.
								<tr key={`${r.model}:${r.source}:${r.updatedAt}:${i}`}>
									<th scope="row" className="pr-3 font-mono font-normal [overflow-wrap:anywhere]">
										{r.model}
									</th>
									<td className="pr-3 text-right tabular-nums">{formatTokens(r.inputTokens)}</td>
									<td className="pr-3 text-right tabular-nums">
										{formatTokens(r.cacheReadTokens)}
									</td>
									<td className="pr-3 text-right tabular-nums">{formatTokens(r.outputTokens)}</td>
									<td className="text-right tabular-nums">
										{formatCost(r.estCostUsd, r.costLowerBound) ?? "unpriced"}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<p className="mt-2 text-muted-foreground">
				Estimated from token counts at published list prices; not a bill. Counted from:{" "}
				{sources.join(", ")}. Turns before AgentPulse started watching, or from a machine that
				doesn't report, aren't included.
				{teamMode &&
					" Usage from this machine's supervisor isn't counted for sessions owned by someone else."}
			</p>
		</section>
	);
}
