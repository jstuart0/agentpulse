/** How usage is worded in the UI (AGEN-164). One place, so the card, the panel and the overview agree. */

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	return String(n);
}

/** "~$0.84", "≥ $0.84" for a lower bound, or null when nothing is priced. */
export function formatCost(
	estCostUsd: number | null | undefined,
	lowerBound: boolean | undefined,
): string | null {
	if (estCostUsd === null || estCostUsd === undefined) return null;
	const body = estCostUsd < 0.01 && estCostUsd > 0 ? "<$0.01" : `$${estCostUsd.toFixed(2)}`;
	return lowerBound ? `≥ ${body}` : `~${body}`;
}

/** The card's chip: "1.2M tokens · ~$0.84", or "1.2M tokens · unpriced". */
export function usageChipText(usage: {
	totalTokens: number;
	estCostUsd: number | null;
	costLowerBound: boolean;
}): string {
	const cost = formatCost(usage.estCostUsd, usage.costLowerBound) ?? "unpriced";
	return `${formatTokens(usage.totalTokens)} tokens · ${cost}`;
}
