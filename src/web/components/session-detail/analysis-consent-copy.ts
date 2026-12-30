/** The words of the analysis-consent switch (AGEN-165). Loaded with the switch, never with the page. */
export const CONSENT = {
	label: "Include in analysis reports",
	help: "Consent covers everything this session recorded, before and after you turn it on. A report reads its recorded prompts, messages and tool activity and sends excerpts of them to the model provider set up for this AgentPulse. In team mode, an admin can read every report that includes this session. Turning this off removes finished reports that include the session, but text already sent to the provider can't be recalled.",
	grantedLive: "Included in analysis reports.",
	withdrawnLive: "Removed from analysis reports.",
	failed: "Couldn't change consent.",
	retry: "Retry",
	pending: "Saving…",
	short: "Analysis reports",
	menuShort: "Reports read this session's recorded activity.",
	menuMore: "What this includes",
	removedHere: "Removed from analysis reports.",
	confirmTitle: (name: string) => `Remove ${name} from analysis reports?`,
	confirmBody: (count: number) =>
		`This deletes ${count} finished ${count === 1 ? "report" : "reports"} that ${count === 1 ? "includes" : "include"} it. Edits to them are deleted too. Turning it back on won't restore ${count === 1 ? "it" : "them"}.`,
	confirmButton: "Remove and delete",
	confirmBusy: "Removing…",
	flagOff:
		"Analysis reports are switched off in Labs. This session is still included; you can remove it.",
	infoLabel: "About including this session in analysis reports",
	notAllowedGrant:
		"Only this session's owner can include it in analysis reports. Ask them to turn it on. You can still remove it.",
} as const;
