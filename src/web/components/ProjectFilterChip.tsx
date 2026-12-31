import { X } from "lucide-react";
import { PROJECT_FILTER_COUNTS_NOTE } from "../lib/project-filter.js";

/** The dashboard's project filter, said where the list is: what it is, what it doesn't narrow, and how to clear it. */
export function ProjectFilterChip({ name, onClear }: { name: string | null; onClear: () => void }) {
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<span
				data-project-filter=""
				className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border bg-card px-3 text-sm text-foreground md:min-h-8"
			>
				<span className="truncate">Project: {name ?? "this project"}</span>
				<span aria-hidden="true">·</span>
				<button
					type="button"
					onClick={onClear}
					aria-label={`Clear the project filter${name ? ` (${name})` : ""}`}
					className="inline-flex min-h-11 items-center gap-1 text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
				>
					<X className="h-3 w-3" aria-hidden="true" />
					Clear
				</button>
			</span>
			<span className="text-xs text-muted-foreground">{PROJECT_FILTER_COUNTS_NOTE}</span>
		</div>
	);
}
