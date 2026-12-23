import { Info } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { Session } from "../../../shared/types.js";
import { useOwnershipUi } from "../../hooks/useOwnershipUi.js";
import { CONSENT } from "../../lib/analysis-copy.js";
import { api } from "../../lib/api.js";
import { consentControl, consentOffer } from "../../pages/analysis-view-state.js";
import { useLabsStore } from "../../stores/labs-store.js";
import { useUserStore } from "../../stores/user-store.js";

export type ConsentToggleVariant = "header" | "menu";

/**
 * "Include in analysis reports" (AGEN-165). The Labs flag gates only turning it on: a session that is included
 * stays visible so it can always be removed. The server decides every change, this mirrors it. Consent covers
 * everything the session recorded.
 */
export function AnalysisConsentToggle({
	session,
	variant = "header",
}: {
	session: Session;
	variant?: ConsentToggleVariant;
}) {
	const flagOn = useLabsStore((s) => s.flags?.analysisReports === true);
	const ownership = useOwnershipUi();
	const userId = useUserStore((s) => s.userId);
	const effectiveRole = useUserStore((s) => s.effectiveRole);
	const [consented, setConsented] = useState<boolean | null>(null);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [failedChange, setFailedChange] = useState<boolean | null>(null);
	const [helpOpen, setHelpOpen] = useState(false);
	const helpId = useId();
	const alive = useRef(true);
	const sessionId = session.sessionId;

	useEffect(() => {
		alive.current = true;
		setConsented(null);
		setFailedChange(null);
		setMessage(null);
		api
			.getAnalysisConsent(sessionId)
			.then((s) => alive.current && setConsented(s.consented && s.valid))
			.catch(() => alive.current && setConsented(null));
		return () => {
			alive.current = false;
		};
	}, [sessionId]);

	const control = consentControl(ownership.ownerGatesSessionActions, session, {
		userId,
		effectiveRole,
	});
	if (consented === null) return null;
	const { visible, mayTurnOn } = consentOffer(flagOn, consented, control);
	if (!visible) return null;
	const blocked = !consented && !mayTurnOn;
	const disabled = pending || blocked;

	async function change(next: boolean) {
		setPending(true);
		setMessage(null);
		setFailedChange(null);
		try {
			const s = await api.setAnalysisConsent(sessionId, next);
			if (alive.current) {
				setConsented(s.consented && s.valid);
				setMessage(next ? CONSENT.grantedLive : CONSENT.withdrawnLive);
			}
		} catch {
			if (alive.current) {
				setMessage(CONSENT.failed);
				setFailedChange(next);
			}
		} finally {
			if (alive.current) setPending(false);
		}
	}

	const help = !flagOn ? CONSENT.flagOff : blocked ? CONSENT.notAllowedGrant : CONSENT.help;
	const status = pending ? CONSENT.pending : message;
	const retry =
		failedChange !== null ? (
			<button
				type="button"
				onClick={() => void change(failedChange)}
				className="ml-1 underline min-h-[44px] md:min-h-0"
			>
				{CONSENT.retry}
			</button>
		) : null;

	if (variant === "menu") {
		return (
			<div className="px-3 py-1.5 text-xs space-y-1">
				<button
					type="button"
					role="menuitemcheckbox"
					aria-checked={consented}
					aria-disabled={disabled}
					aria-describedby={helpId}
					onClick={() => {
						if (!disabled) void change(!consented);
					}}
					className="flex w-full items-center gap-2 min-h-[44px] text-left aria-disabled:opacity-60"
				>
					<span
						aria-hidden="true"
						className={`inline-block h-4 w-4 rounded border border-border text-center leading-4 ${
							consented ? "bg-primary text-primary-foreground" : ""
						}`}
					>
						{consented ? "✓" : ""}
					</span>
					<span>{CONSENT.label}</span>
				</button>
				<p id={helpId} className="text-[11px] text-muted-foreground max-w-[18rem]">
					{help}
				</p>
				<output className="text-[11px]">
					{status}
					{retry}
				</output>
			</div>
		);
	}

	return (
		<div className="relative flex items-center gap-1">
			<button
				type="button"
				role="switch"
				aria-checked={consented}
				aria-label={CONSENT.label}
				aria-disabled={disabled}
				aria-busy={pending}
				aria-describedby={helpId}
				onClick={() => {
					if (!disabled) void change(!consented);
				}}
				className="inline-flex min-h-[44px] md:min-h-0 items-center gap-2 rounded-md border border-border px-2.5 py-1 text-[11px] font-medium hover:bg-accent transition-colors aria-disabled:opacity-60"
			>
				<span
					aria-hidden="true"
					className={`relative inline-block h-3.5 w-6 rounded-full transition-colors ${
						consented ? "bg-primary" : "bg-muted-foreground/40"
					}`}
				>
					<span
						className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-background transition-all ${
							consented ? "left-3" : "left-0.5"
						}`}
					/>
				</span>
				{CONSENT.short}
			</button>
			<button
				type="button"
				aria-label={CONSENT.infoLabel}
				aria-expanded={helpOpen}
				onClick={() => setHelpOpen((v) => !v)}
				className="inline-flex min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 items-center justify-center rounded-md p-1.5 text-muted-foreground hover:text-foreground"
			>
				<Info className="w-3.5 h-3.5" aria-hidden="true" />
			</button>
			<p
				id={helpId}
				className={
					helpOpen
						? "absolute right-0 top-full z-30 mt-1 w-72 rounded-md border border-border bg-card p-2 text-[11px] text-muted-foreground shadow-lg"
						: "sr-only"
				}
			>
				{help}
			</p>
			{(status || retry) && (
				<output className="text-[11px]">
					{status}
					{retry}
				</output>
			)}
		</div>
	);
}
