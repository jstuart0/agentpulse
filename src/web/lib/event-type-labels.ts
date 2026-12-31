/**
 * Plain words for the event names the Search page filters and lists by (audit M3): a person asks for a
 * "Prompt" or a "Reply", not for `UserPromptSubmit` or `AssistantMessage`. An event name this table doesn't know is
 * shown as it came, never hidden.
 */
export const SEARCH_EVENT_TYPE_LABELS = {
	UserPromptSubmit: "Prompt",
	AssistantMessage: "Reply",
	Stop: "Turn finished",
	TaskCreated: "Task created",
	TaskCompleted: "Task completed",
	AiProposal: "AI proposal",
	AiReport: "AI report",
	AiHitlRequest: "Approval request",
} as const;

export type SearchEventType = keyof typeof SEARCH_EVENT_TYPE_LABELS;

export function eventTypeLabel(raw: string): string {
	return Object.hasOwn(SEARCH_EVENT_TYPE_LABELS, raw)
		? SEARCH_EVENT_TYPE_LABELS[raw as SearchEventType]
		: raw;
}

/** The "Event type" filter's options, in the order shown, after "Any". */
export const SEARCH_EVENT_TYPE_OPTIONS = (
	Object.keys(SEARCH_EVENT_TYPE_LABELS) as SearchEventType[]
).map((value) => ({ value, label: SEARCH_EVENT_TYPE_LABELS[value] }));

/** The session-status filter's "idle" entry: the word "Lifecycle" meant nothing to a viewer. */
export const IDLE_STATUS_FILTER_LABEL = "Idle (no recent activity)";
