/**
 * AGEN-183: apart from `file-changes-view.ts` because the session page needs it on every render, and the
 * rest of the view belongs to the lazy Changes chunk.
 */
import { EDIT_TOOL_NAMES } from "../../../shared/file-changes.js";
import type { SessionEvent } from "../../../shared/types.js";

/** The highest id of a row on the page that reports a finished edit call; 0 when there is none. */
export function newestEditEventId(events: readonly SessionEvent[]): number {
	let newest = 0;
	for (const event of events) {
		if (event.eventType !== "PostToolUse" && event.eventType !== "PostToolUseFailure") continue;
		const tool = event.toolName?.toLowerCase() ?? "";
		if ((EDIT_TOOL_NAMES as readonly string[]).includes(tool) && event.id > newest) {
			newest = event.id;
		}
	}
	return newest;
}
