import { Info } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Session } from "../../../shared/types.js";
import { useOwnershipUi } from "../../hooks/useOwnershipUi.js";
import { consentApi } from "../../lib/analysis-consent-api.js";
import { useLabsStore } from "../../stores/labs-store.js";
import { useUserStore } from "../../stores/user-store.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { CONSENT } from "./analysis-consent-copy.js";
import { consentAction, consentControl, consentOffer } from "./analysis-consent-view.js";

export type ConsentToggleVariant = "header" | "menu";

/**
 * "Include in analysis reports" (AGEN-165). The Labs flag gates only turning it on: a session that is included
 * stays visible so it can always be removed. The server decides every change, this mirrors it. Turning it off
 * deletes the finished reports that include the session, so it asks first when there are any.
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
	const [affected, setAffected] = useState(0);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [failedChange, setFailedChange] = useState<boolean | null>(null);
	const [helpOpen, setHelpOpen] = useState(false);
	const [confirming, setConfirming] = useState<number | null>(null);
	const [confirmError, setConfirmError] = useState<string | null>(null);
	const [removed, setRemoved] = useState(false);
	const helpId = useId();
	const alive = useRef(true);
	const rootRef = useRef<HTMLDivElement>(null);
	const infoRef = useRef<HTMLButtonElement>(null);
	const removedRef = useRef<HTMLElement>(null);
	const sessionId = session.sessionId;
	const sessionName = session.displayName ?? sessionId;

	useEffect(() => {
		alive.current = true;
		setConsented(null);
		setFailedChange(null);
		setMessage(null);
		setRemoved(false);
		consentApi
			.getAnalysisConsent(sessionId)
			.then((s) => {
				if (!alive.current) return;
				setConsented(s.consented && s.valid);
				setAffected(s.affectedReports ?? 0);
			})
			.catch(() => alive.current && setConsented(null));
		return () => {
			alive.current = false;
		};
	}, [sessionId]);

	// The help popover closes on Escape (focus back on its button) and on a press outside it.
	useEffect(() => {
		if (!helpOpen || variant !== "header") return;
		function onKey(e: KeyboardEvent) {
			if (e.key !== "Escape") return;
			setHelpOpen(false);
			infoRef.current?.focus();
		}
		function onPointer(e: MouseEvent) {
			if (!rootRef.current?.contains(e.target as Node)) setHelpOpen(false);
		}
		document.addEventListener("keydown", onKey);
		document.addEventListener("mousedown", onPointer);
		return () => {
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("mousedown", onPointer);
		};
	}, [helpOpen, variant]);

	// With the Labs flag off the switch has nothing left to offer once consent is removed: say so, and focus it.
	useEffect(() => {
		if (removed) removedRef.current?.focus();
	}, [removed]);

	const control = consentControl(ownership.ownerGatesSessionActions, session, {
		userId,
		effectiveRole,
	});
	if (consented === null && !removed) return null;
	const offer = consentOffer(flagOn, consented === true, control);
	if (!offer.visible && !removed) return null;
	const mayTurnOn = offer.mayTurnOn;

	async function change(next: boolean): Promise<boolean> {
		setPending(true);
		setMessage(null);
		setFailedChange(null);
		try {
			const s = await consentApi.setAnalysisConsent(sessionId, next);
			if (!alive.current) return true;
			const now = s.consented && s.valid;
			setConsented(now);
			setAffected(s.affectedReports ?? 0);
			setMessage(next ? CONSENT.grantedLive : CONSENT.withdrawnLive);
			if (!next && !flagOn) setRemoved(true);
			return true;
		} catch {
			if (alive.current) {
				setMessage(CONSENT.failed);
				setFailedChange(next);
			}
			return false;
		} finally {
			if (alive.current) setPending(false);
		}
	}

	async function press() {
		if (pending || consented === null) return;
		const current = consented;
		let count = affected;
		if (current) {
			// A report finished since this page loaded still counts: ask the server now.
			try {
				count = (await consentApi.getAnalysisConsent(sessionId)).affectedReports ?? affected;
			} catch {
				count = affected;
			}
		}
		const action = consentAction(current, count);
		if (action === "confirm_withdraw") {
			setConfirmError(null);
			setConfirming(count);
			return;
		}
		await change(action === "grant");
	}

	async function confirmWithdraw() {
		setConfirmError(null);
		const ok = await change(false);
		if (ok) setConfirming(null);
		else setConfirmError(CONSENT.failed);
	}

	const blocked = consented === false && !mayTurnOn;
	const disabled = pending || blocked;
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

	const dialog =
		confirming !== null ? (
			<ConfirmDialog
				title={CONSENT.confirmTitle(sessionName)}
				destructive
				confirmLabel={CONSENT.confirmButton}
				busyLabel={CONSENT.confirmBusy}
				busy={pending}
				error={confirmError}
				fallbackFocusId="session-more-actions"
				onConfirm={() => void confirmWithdraw()}
				onCancel={() => setConfirming(null)}
			>
				<p>{CONSENT.confirmBody(confirming)}</p>
			</ConfirmDialog>
		) : null;

	if (variant === "menu") {
		return (
			<>
				{removed && !consented ? (
					<button
						type="button"
						role="menuitem"
						aria-disabled="true"
						ref={removedRef as React.RefObject<HTMLButtonElement>}
						className="block w-full px-3 py-1.5 min-h-[44px] text-left text-xs text-muted-foreground"
					>
						{CONSENT.removedHere}
					</button>
				) : (
					<>
						<button
							type="button"
							role="menuitemcheckbox"
							aria-checked={consented === true}
							aria-disabled={disabled}
							onClick={() => void press()}
							className="block w-full px-3 py-1.5 min-h-[44px] text-left text-xs hover:bg-muted aria-disabled:opacity-60"
						>
							<span className="flex items-center gap-2">
								<span
									aria-hidden="true"
									className={`inline-block h-4 w-4 rounded border border-border text-center leading-4 ${
										consented ? "bg-primary text-primary-foreground" : ""
									}`}
								>
									{consented ? "✓" : ""}
								</span>
								{CONSENT.label}
								{pending ? ` (${CONSENT.pending})` : ""}
							</span>
							<span className="block pl-6 text-[11px] text-muted-foreground">
								{blocked ? CONSENT.notAllowedGrant : CONSENT.menuShort}
							</span>
						</button>
						<button
							type="button"
							role="menuitem"
							aria-expanded={helpOpen}
							onClick={() => setHelpOpen((v) => !v)}
							className="block w-full px-3 py-1.5 min-h-[44px] text-left text-xs hover:bg-muted"
						>
							{CONSENT.menuMore}
							{helpOpen && (
								<span className="mt-1 block max-w-[18rem] text-[11px] text-muted-foreground">
									{help}
								</span>
							)}
						</button>
						{failedChange !== null && (
							<button
								type="button"
								role="menuitem"
								onClick={() => void change(failedChange)}
								className="block w-full px-3 py-1.5 min-h-[44px] text-left text-xs text-red-800 dark:text-red-300 hover:bg-muted"
							>
								{CONSENT.failed} {CONSENT.retry}
							</button>
						)}
					</>
				)}
				{dialog}
				{createPortal(
					<output className="sr-only" aria-live="polite">
						{status}
					</output>,
					document.body,
				)}
			</>
		);
	}

	if (removed && !consented) {
		return (
			<output
				ref={removedRef as React.RefObject<HTMLOutputElement>}
				tabIndex={-1}
				className="inline-flex min-h-[44px] md:min-h-0 items-center rounded-md border border-border px-2.5 py-1 text-[11px] text-muted-foreground outline-none"
			>
				{CONSENT.removedHere}
			</output>
		);
	}

	return (
		<div ref={rootRef} className="relative flex items-center gap-1">
			<button
				type="button"
				role="switch"
				aria-checked={consented === true}
				aria-label={CONSENT.label}
				aria-disabled={disabled}
				aria-busy={pending}
				aria-describedby={helpId}
				onClick={() => void press()}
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
				ref={infoRef}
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
			{dialog}
		</div>
	);
}
