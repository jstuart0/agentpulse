/**
 * What `GET /api/v1/instance` says about the server's transcript sync (AGEN-163, D11). Shared so the server
 * that builds it and the dashboard that shows it can't disagree about the shape.
 */
export const TRANSCRIPT_POLICY_REASONS = [
	"no_parser",
	"relative_path",
	"too_long",
	"unc_path",
	"dot_segment",
	"outside_root",
	"name_mismatch",
	"not_regular_file",
	"not_owner",
	"multiple_links",
] as const;
export type TranscriptPolicyReason = (typeof TRANSCRIPT_POLICY_REASONS)[number];

export const TRANSCRIPT_OPERATIONAL_REASONS = [
	"missing",
	"unreadable",
	"changed_while_opening",
] as const;
export type TranscriptOperationalReason = (typeof TRANSCRIPT_OPERATIONAL_REASONS)[number];

export type TranscriptSyncStatus = {
	setting: "auto" | "on" | "off";
	active: boolean;
	reason?: "team_mode" | "off" | "rules_invalid" | "rules_unverifiable";
	rules: "none" | "ok" | "invalid";
	/** The server's home path; manage callers only. */
	rulesHome?: string;
	warning?: "rules_home_mismatch";
	counts: {
		rejected: Record<TranscriptPolicyReason, number>;
		operational: Record<TranscriptOperationalReason, number>;
		excluded: number;
		excludeUndecided: number;
		linesTooLong: number;
		bytesRead: number;
		identityResets: number;
	};
};
