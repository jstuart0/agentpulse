import { useEffect, useId, useRef, useState } from "react";
import type { Session } from "../../../shared/types.js";
import { useOwnershipUi } from "../../hooks/useOwnershipUi.js";
import { CONSENT } from "../../lib/analysis-copy.js";
import { api } from "../../lib/api.js";
import { consentControl } from "../../pages/analysis-view-state.js";
import { useLabsStore } from "../../stores/labs-store.js";
import { useUserStore } from "../../stores/user-store.js";

/**
 * "Include in analysis reports" (AGEN-165). Shown only while the Labs flag is on and the viewer may grant or
 * withdraw; the server decides every change, this mirrors it. Consent covers everything the session recorded.
 */
export function AnalysisConsentToggle({ session }: { session: Session }) {
	const enabled = useLabsStore((s) => s.flags?.analysisReports === true);
	const ownership = useOwnershipUi();
	const userId = useUserStore((s) => s.userId);
	const effectiveRole = useUserStore((s) => s.effectiveRole);
	const [consented, setConsented] = useState<boolean | null>(null);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const helpId = useId();
	const alive = useRef(true);
	const sessionId = session.sessionId;

	useEffect(() => {
		alive.current = true;
		if (!enabled) return;
		setConsented(null);
		api
			.getAnalysisConsent(sessionId)
			.then((s) => alive.current && setConsented(s.consented && s.valid))
			.catch(() => alive.current && setConsented(null));
		return () => {
			alive.current = false;
		};
	}, [enabled, sessionId]);

	const control = consentControl(ownership.ownerGatesSessionActions, session, {
		userId,
		effectiveRole,
	});
	if (!enabled || control === "hidden" || consented === null) return null;
	const mayTurnOn = control === "toggle";
	const disabled = pending || (!consented && !mayTurnOn);

	async function change(next: boolean) {
		setPending(true);
		setMessage(null);
		try {
			const s = await api.setAnalysisConsent(sessionId, next);
			if (alive.current) {
				setConsented(s.consented && s.valid);
				setMessage(next ? CONSENT.grantedLive : CONSENT.withdrawnLive);
			}
		} catch {
			if (alive.current) setMessage(CONSENT.failed);
		} finally {
			if (alive.current) setPending(false);
		}
	}

	return (
		<div className="px-3 py-1.5 text-xs space-y-1">
			<label className="flex items-center gap-2 min-h-[32px]">
				<input
					type="checkbox"
					checked={consented}
					disabled={disabled}
					aria-describedby={helpId}
					onChange={(e) => void change(e.target.checked)}
				/>
				<span>{CONSENT.label}</span>
			</label>
			<p id={helpId} className="text-[11px] text-muted-foreground max-w-[18rem]">
				{!consented && !mayTurnOn ? CONSENT.notAllowedGrant : CONSENT.help}
			</p>
			<p className="text-[11px]" aria-live="polite">
				{message}
			</p>
		</div>
	);
}
