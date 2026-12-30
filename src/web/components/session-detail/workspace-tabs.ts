import { type WorkspaceTabId, tabBadgeAccessibleName } from "../../lib/session-summary-core.js";

/** The id prefix of the section tabs and their panel (`workspace-tab-<id>`, `workspace-panel-<id>`). */
export const WORKSPACE_TAB_PREFIX = "workspace";

export interface WorkspaceTabInputs {
	instructionsLabel: string;
	hasLaunch: boolean;
	aiTabEnabled: boolean;
	summaryAvailable: boolean;
	/** The word on the Summary tab while a summary is being made. */
	summaryBadge: string | null;
}

export interface WorkspaceTabEntry {
	id: WorkspaceTabId;
	label: string;
	badge: string | null;
	/** The accessible name of the tab when it carries a badge. */
	ariaLabel: string | undefined;
}

/** Overview, Summary, Activity, Changes, Notes, instructions, Launch, AI: Summary, Launch and AI only when they apply. Both layouts list the same tabs. */
export function workspaceTabEntries(inputs: WorkspaceTabInputs): WorkspaceTabEntry[] {
	const entry = (
		id: WorkspaceTabId,
		label: string,
		badge: string | null = null,
	): WorkspaceTabEntry => ({
		id,
		label,
		badge,
		ariaLabel:
			badge !== null
				? `${label}, ${tabBadgeAccessibleName(badge as "Summarizing" | "New" | null)}`
				: undefined,
	});
	const out = [entry("overview", "Overview")];
	if (inputs.summaryAvailable) out.push(entry("summary", "Summary", inputs.summaryBadge));
	out.push(entry("activity", "Activity"), entry("changes", "Changes"), entry("notes", "Notes"));
	out.push(entry("instructions", inputs.instructionsLabel));
	if (inputs.hasLaunch) out.push(entry("launch", "Launch"));
	if (inputs.aiTabEnabled) out.push(entry("ai", "AI"));
	return out;
}
