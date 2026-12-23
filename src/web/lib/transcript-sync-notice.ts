import type { TranscriptSyncStatus } from "../../shared/transcript-sync-status.js";

/**
 * The one line Settings shows about the server's transcript sync (AGEN-163), or null when there is nothing to
 * say. React renders it as text; nothing here comes from the server except the closed `reason` and `warning`
 * words.
 */
export function transcriptSyncNotice(
	status: Pick<TranscriptSyncStatus, "reason" | "warning"> | null | undefined,
): string | null {
	if (!status) return null;
	if (status.reason === "team_mode") {
		return "Assistant replies aren't read from transcript files in team mode. Set AGENTPULSE_TRANSCRIPT_SYNC=on on the server to read them.";
	}
	if (status.reason === "off") {
		return "Reading transcript files is off (AGENTPULSE_TRANSCRIPT_SYNC).";
	}
	if (status.reason === "rules_invalid") {
		return "Transcript files aren't read: this server machine's exclude file has an error.";
	}
	if (status.reason === "rules_unverifiable") {
		return "Transcript files aren't read: this server runs in a container and found no exclude file in its own home, so it can't tell which directories you excluded. Mount the exclude file, or set AGENTPULSE_TRANSCRIPT_SYNC=on to read them anyway.";
	}
	if (status.warning === "rules_home_mismatch") {
		return "This server runs in a container and found no exclude file in its own home, so exclude rules from the machine the transcripts come from aren't applied. Reading is on because AGENTPULSE_TRANSCRIPT_SYNC=on; mount the exclude file or set it to off.";
	}
	return null;
}
