/**
 * What counts as a failure on the session page (M7). Kept apart from `failure-summary.ts` so the page can ask
 * "is there anything to summarise" in a few bytes and load the summary only when there is.
 */
/** A prompt turn that ended in failure (written by the supervisor). */
export const TURN_FAILED_EVENT = "HeadlessPromptFailed";
/** A tool call that failed (written by hooks). */
export const TOOL_FAILED_EVENT = "PostToolUseFailure";
/** How many events the session read embeds: a full page means older rows may exist that aren't loaded. */
export const EVENTS_PAGE_LIMIT = 500;

/** True when the loaded rows, a control action or the session's own status say something failed. */
export function hasFailureSignal(
	events: ReadonlyArray<{ eventType: string }>,
	actions: ReadonlyArray<{ status: string }>,
	sessionStatus: string,
): boolean {
	return (
		sessionStatus === "failed" ||
		actions.some((a) => a.status === "failed") ||
		events.some((e) => e.eventType === TURN_FAILED_EVENT || e.eventType === TOOL_FAILED_EVENT)
	);
}
