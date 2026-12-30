import { useUiVariantStore } from "../stores/ui-variant-store.js";
/**
 * Tells the server which layout this browser shows, so the instance can count how many people use each
 * (UI usability campaign). Fire and forget: every outcome (a refusal, a 429, a network error, an opted-out
 * server's 204) is ignored and nothing is retried inside the window.
 *
 *   load            once per 24 h per viewer when the app opens
 *   switch          on every switch of the layout, and on every switch of the Current layout's session list
 *   default_change  the first load where the effective layout differs from the last one reported
 *
 * `agentpulse.layoutReportedAt.<viewer>` holds `<ms>:<layout>`. With storage unavailable nothing is
 * remembered, so a load reports once per page load and a default change can't be seen.
 */
import { request } from "./api.js";
import {
	type KeyValueStorage,
	type UiVariant,
	guardedLocalStorage,
	parseVariant,
	reportedAtKey,
	sessionListModeKey,
} from "./ui-variant.js";

/** Which arrangement of the Current layout's session list the viewer uses. Classic has none. */
export type SessionListReport = "status" | "tree";

/** The stored arrangement of a Current viewer (the setting's default, by status, when nothing is stored). */
export function storedSessionList(
	storage: KeyValueStorage | null,
	userId: string | null,
): SessionListReport {
	try {
		return storage?.getItem(sessionListModeKey(userId)) === "tree" ? "tree" : "status";
	} catch {
		return "status";
	}
}

export type LayoutReason = "load" | "switch" | "default_change";
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface LastReport {
	at: number;
	layout: UiVariant;
}

export function parseLastReport(raw: string | null): LastReport | null {
	if (raw === null) return null;
	const sep = raw.indexOf(":");
	if (sep < 1) return null;
	const at = Number(raw.slice(0, sep));
	const layout = parseVariant(raw.slice(sep + 1));
	return Number.isFinite(at) && at > 0 && layout ? { at, layout } : null;
}

/** What a page load should report, if anything. */
export function reasonForLoad(
	last: LastReport | null,
	effective: UiVariant,
	nowMs: number,
): LayoutReason | null {
	if (last && last.layout !== effective) return "default_change";
	if (!last || nowMs - last.at >= REPORT_WINDOW_MS || nowMs < last.at) return "load";
	return null;
}

let reportedThisPageLoad = false;

function send(layout: UiVariant, reason: LayoutReason, sessionList?: SessionListReport): void {
	// The server answers 204, which `request` then fails to parse: every outcome is ignored on purpose.
	// `sessionList` is Current only: Classic's body has exactly the two keys it always had.
	const body =
		layout === "current" && sessionList ? { layout, reason, sessionList } : { layout, reason };
	void request<unknown>(
		"/ui-layout",
		{ method: "POST", body: JSON.stringify(body) },
		{ background: true },
	).catch(() => {});
}

function remember(
	storage: KeyValueStorage | null,
	viewer: string,
	layout: UiVariant,
	nowMs: number,
) {
	try {
		storage?.setItem(reportedAtKey(viewer), `${nowMs}:${layout}`);
	} catch {
		// Storage refused: the page-load flag below is the only memory.
	}
}

/** The load trigger: reports at most once per window per viewer (once per page load with no storage). */
export function reportLayoutOnLoad(
	storage: KeyValueStorage | null,
	viewer: string,
	effective: UiVariant,
	nowMs: number = Date.now(),
	sessionList?: SessionListReport,
): void {
	if (reportedThisPageLoad) return;
	let raw: string | null = null;
	try {
		raw = storage?.getItem(reportedAtKey(viewer)) ?? null;
	} catch {
		raw = null;
	}
	const reason = reasonForLoad(parseLastReport(raw), effective, nowMs);
	if (!reason) return;
	reportedThisPageLoad = true;
	remember(storage, viewer, effective, nowMs);
	send(effective, reason, sessionList);
}

/** The switch trigger: every switch reports. */
export function reportLayoutSwitch(
	storage: KeyValueStorage | null,
	viewer: string,
	layout: UiVariant,
	nowMs: number = Date.now(),
	sessionList?: SessionListReport,
): void {
	remember(storage, viewer, layout, nowMs);
	send(layout, "switch", sessionList);
}

/**
 * The session-list trigger: the viewer changed the Current layout's session-list setting, so the new arrangement
 * is reported once, as a switch. Nothing is sent before the viewer's layout is known or while Classic is on.
 */
export function reportSessionListSwitch(arrangement: SessionListReport): void {
	const { viewer, variant } = useUiVariantStore.getState();
	if (viewer === null || variant !== "current") return;
	reportLayoutSwitch(guardedLocalStorage(), viewer, "current", Date.now(), arrangement);
}

/** Test only. */
export function resetLayoutReportForTests(): void {
	reportedThisPageLoad = false;
}
