import { Link } from "react-router-dom";
import type { ControlAction, Session, SessionEvent } from "../../../shared/types.js";
import {
	EARLIER_FAILURES_NOT_LOADED,
	failureHeadline,
	summarizeFailures,
} from "../../lib/failure-summary.js";

/**
 * M7: what failed, one short block under the header (both layouts). Each failure that has a row in the
 * timeline links to it through the page's existing `#event-<id>` reveal, which switches to Activity and to a
 * view and filters that show the row. Loaded on demand: a session with no failure never fetches it.
 */
export function FailureSummary(props: {
	events: readonly SessionEvent[];
	controlActions: readonly ControlAction[];
	sessionStatus: Session["status"];
	loadedEventCount: number;
}) {
	const model = summarizeFailures(props);
	if (model.total === 0) return null;
	const hidden = model.total - model.items.length;
	return (
		<section
			aria-label="Failures"
			data-failure-summary=""
			className="mx-3 mt-2 flex-shrink-0 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs md:mx-6"
		>
			<h2 className="font-medium text-red-800 dark:text-red-300">{failureHeadline(model)}</h2>
			<ul className="mt-1 space-y-0.5">
				{model.items.map((item) => (
					<li key={item.key} className="flex flex-wrap items-center gap-x-2 text-foreground">
						<span className="min-w-0 break-words">{item.text}</span>
						{item.eventId !== null ? (
							<Link
								to={{ search: "?tab=activity", hash: `#event-${item.eventId}` }}
								className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2 md:min-h-8"
							>
								Show in activity
							</Link>
						) : null}
					</li>
				))}
			</ul>
			{hidden > 0 ? (
				<p className="mt-1 text-muted-foreground">
					{hidden === 1 ? "1 more failure" : `${hidden} more failures`} in the loaded rows
				</p>
			) : null}
			{model.earlierNotLoaded ? (
				<p className="mt-1 text-muted-foreground">{EARLIER_FAILURES_NOT_LOADED}</p>
			) : null}
		</section>
	);
}
