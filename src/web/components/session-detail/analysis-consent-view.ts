/** What the analysis-consent switch offers and does, without React (AGEN-165). Loaded with the switch. */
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

/**
 * What the consent control offers. The Labs flag gates only turning consent on (C17): a session that is already
 * included keeps its control while the flag is off, so it can always be removed.
 */
export function consentOffer(
	flagOn: boolean,
	consented: boolean,
	control: ConsentControl,
): { visible: boolean; mayTurnOn: boolean } {
	if (control === "hidden") return { visible: false, mayTurnOn: false };
	if (!flagOn && !consented) return { visible: false, mayTurnOn: false };
	return { visible: true, mayTurnOn: flagOn && control === "toggle" };
}

export type ConsentAction = "grant" | "withdraw" | "confirm_withdraw";

/**
 * What a press on the consent switch does. Turning it off deletes the finished reports that include the session
 * and turning it back on doesn't restore them, so a withdrawal that would delete any asks first; with none to
 * delete it goes straight through.
 */
export function consentAction(consented: boolean, affectedReports: number): ConsentAction {
	if (!consented) return "grant";
	return affectedReports > 0 ? "confirm_withdraw" : "withdraw";
}
