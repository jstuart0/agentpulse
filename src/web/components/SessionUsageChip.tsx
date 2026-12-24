import type { Session } from "../../shared/types.js";
import { usageChipText } from "../lib/usage-format.js";

/** The card's usage chip (AGEN-164); lazy so the dashboard's entry stays small. */
export default function SessionUsageChip({ usage }: { usage: NonNullable<Session["usage"]> }) {
	return (
		<span
			className="text-xs text-muted-foreground"
			title="Estimated from the tokens this session used. Not a bill."
			data-usage-chip
		>
			{usageChipText(usage)}
		</span>
	);
}
