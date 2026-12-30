import { cleanHostText } from "../../shared/clean-host-text.js";
import type { ControlAction, Session, SessionEvent } from "../../shared/types.js";
import { isStoppedTurnRow } from "../components/session-detail/TimelineView.js";
import { controlActionLabel } from "../components/session-detail/session-takeover-view.js";
import { EVENTS_PAGE_LIMIT, TOOL_FAILED_EVENT, TURN_FAILED_EVENT } from "./failure-signal.js";

/** One failure the page can name. `eventId` is set when a row in the timeline shows it (the jump target). */
export interface FailureItem {
	key: string;
	kind: "turn" | "tool" | "action" | "session";
	text: string;
	eventId: number | null;
}

export interface FailureSummaryModel {
	/** The newest failures first, at most `MAX_FAILURES_SHOWN`. */
	items: FailureItem[];
	/** How many failures the loaded rows hold (items may be fewer). */
	total: number;
	/** The session read was a full page: older failures may exist that aren't loaded. */
	earlierNotLoaded: boolean;
}

export const MAX_FAILURES_SHOWN = 3;
export const SESSION_FAILED_TEXT = "The session ended in failure, and no failure row is loaded.";
export const EARLIER_FAILURES_NOT_LOADED = "Earlier failures not loaded";

type EventRow = Pick<SessionEvent, "id" | "eventType" | "content"> &
	Partial<Pick<SessionEvent, "rawPayload">>;

/**
 * What failed, from the rows the page holds (M7): failed prompt turns (not a turn a person stopped), failed
 * tool calls, failed control actions (a launch retry, a resume, a prompt) and the session's own failed status.
 * Pure: the caller decides where to show it. `events` are in any order; newest (highest id) first in the result.
 */
export function summarizeFailures(input: {
	events: readonly EventRow[];
	controlActions: readonly Pick<
		ControlAction,
		"id" | "actionType" | "status" | "error" | "metadata"
	>[];
	sessionStatus: Session["status"];
	/** How many events the session read returned (not counting live ones): a full page may hide older ones. */
	loadedEventCount: number;
}): FailureSummaryModel {
	const rows: FailureItem[] = [];
	const failedEvents = input.events
		.filter(
			(e) =>
				(e.eventType === TURN_FAILED_EVENT && !isStoppedTurnRow(e)) ||
				e.eventType === TOOL_FAILED_EVENT,
		)
		.sort((a, b) => b.id - a.id);
	for (const e of failedEvents) {
		const text = cleanHostText(e.content);
		rows.push({
			key: `event-${e.id}`,
			kind: e.eventType === TURN_FAILED_EVENT ? "turn" : "tool",
			text:
				text ??
				(e.eventType === TURN_FAILED_EVENT ? "A turn didn't finish." : "A tool call failed."),
			eventId: e.id,
		});
	}
	for (const a of input.controlActions) {
		if (a.status !== "failed") continue;
		const why = cleanHostText(a.error);
		rows.push({
			key: `action-${a.id}`,
			kind: "action",
			text: `The ${controlActionLabel(a)} request failed${why ? `: ${why}` : "."}`,
			eventId: null,
		});
	}
	if (rows.length === 0 && input.sessionStatus === "failed") {
		rows.push({ key: "session", kind: "session", text: SESSION_FAILED_TEXT, eventId: null });
	}
	return {
		items: rows.slice(0, MAX_FAILURES_SHOWN),
		total: rows.length,
		earlierNotLoaded: rows.length > 0 && input.loadedEventCount >= EVENTS_PAGE_LIMIT,
	};
}

/** The line above the items: how many, in words. */
export function failureHeadline(model: Pick<FailureSummaryModel, "total">): string {
	return model.total === 1
		? "1 failure in this session"
		: `${model.total} failures in this session`;
}
