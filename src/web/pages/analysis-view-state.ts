/**
 * The analysis page's logic, without React (AGEN-165): the picker, the time range, what a preview says, whether a
 * run may be started, and when to poll. Words come from `lib/analysis-copy.ts`.
 */
import {
	ANALYSIS_MAX_SESSIONS,
	type AnalysisPreview,
	type AnalysisPreviewSession,
	type AnalysisRunListEntry,
	type AnalysisRunResponse,
} from "../../shared/analysis-report.js";
import { PAGE } from "../lib/analysis-copy.js";

export const MAX_PICK = ANALYSIS_MAX_SESSIONS;
export const POLL_MS = 2500;

export type WindowPreset = "6h" | "24h" | "3d" | "7d";
export const WINDOW_PRESETS: Array<{ id: WindowPreset; label: string; ms: number }> = [
	{ id: "6h", label: "Last 6 hours", ms: 6 * 3_600_000 },
	{ id: "24h", label: "Last 24 hours", ms: 24 * 3_600_000 },
	{ id: "3d", label: "Last 3 days", ms: 3 * 86_400_000 },
	{ id: "7d", label: "Last 7 days", ms: 7 * 86_400_000 },
];

export interface TimeRange {
	from: string;
	to: string;
}

export function rangeFor(preset: WindowPreset, now: Date): TimeRange {
	const found = WINDOW_PRESETS.find((p) => p.id === preset) ?? WINDOW_PRESETS[1];
	const ms = found?.ms ?? 86_400_000;
	return { from: new Date(now.getTime() - ms).toISOString(), to: now.toISOString() };
}

/** Adds or removes a session; adding a ninth is refused and leaves the list as it was. */
export function togglePick(
	picked: readonly string[],
	id: string,
): { ids: string[]; refused: boolean } {
	if (picked.includes(id)) return { ids: picked.filter((p) => p !== id), refused: false };
	if (picked.length >= MAX_PICK) return { ids: [...picked], refused: true };
	return { ids: [...picked, id], refused: false };
}

/** Notes a preview row carries, in the order a reader needs them. */
export function previewNotes(session: AnalysisPreviewSession): string[] {
	const notes: string[] = [];
	if (!session.consented) notes.push(PAGE.notConsented);
	if (session.eventsInRange === 0) notes.push(PAGE.noEvents);
	if (session.eventsInRangeCapped) notes.push(PAGE.capped);
	if (session.windowBeyondScan) notes.push(PAGE.windowBeyondScan);
	return notes;
}

export interface StartState {
	ok: boolean;
	reason: string | null;
}

/** A run may start when the picked sessions and range are the ones last previewed and every one is consented. */
export function startState(
	picked: readonly string[],
	range: TimeRange | null,
	preview: AnalysisPreview | null,
	busy: boolean,
): StartState {
	if (busy) return { ok: false, reason: null };
	if (picked.length === 0) return { ok: false, reason: "Choose at least one session." };
	if (!range || !preview) return { ok: false, reason: "Preview the coverage first." };
	const previewed = preview.sessions.map((s) => s.sessionId);
	const same =
		previewed.length === picked.length &&
		picked.every((id) => previewed.includes(id)) &&
		preview.from === range.from &&
		preview.to === range.to;
	if (!same) return { ok: false, reason: "Preview the coverage again: the choices changed." };
	if (preview.sessions.some((s) => !s.consented)) return { ok: false, reason: PAGE.notConsented };
	return { ok: true, reason: null };
}

export function isActiveStatus(status: string): boolean {
	return status === "queued" || status === "running";
}

/** Poll while one of your own runs is waiting or running; never for a tombstone or someone else's. */
export function shouldPoll(
	runs: readonly AnalysisRunListEntry[],
	detail: AnalysisRunResponse | null,
): boolean {
	if (detail?.mine && isActiveStatus(detail.status)) return true;
	return runs.some((r) => r.mine && isActiveStatus(r.status));
}

export function entryTitle(entry: AnalysisRunListEntry): string {
	if (entry.kind === "tombstone")
		return entry.state === "purged" ? "Removed report" : "Hidden report";
	return `${entry.sessionCount} session${entry.sessionCount === 1 ? "" : "s"}`;
}

/** What a viewer may do about consent for one session (display only; the server decides). */
export type ConsentControl = "toggle" | "withdraw_only" | "hidden";

export function consentControl(
	teamMode: boolean,
	session: { ownerUserId?: string | null },
	viewer: { userId?: string | null; effectiveRole?: "admin" | "member" | null },
): ConsentControl {
	if (!teamMode) return "toggle";
	const owner = session.ownerUserId ?? null;
	if (owner === null) return viewer.effectiveRole === "admin" ? "toggle" : "withdraw_only";
	if (viewer.userId != null && viewer.userId === owner) return "toggle";
	return viewer.effectiveRole === "admin" ? "withdraw_only" : "hidden";
}
