import { useCallback, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Session, SessionEvent } from "../../../shared/types.js";
import { useCopyFeedback } from "../../hooks/useCopyFeedback.js";
import { AnalysisConsentSwitch } from "./AnalysisConsentSwitch.js";
import { useDismiss, useFocusFirstOnOpen } from "../../hooks/useDismiss.js";
import { buildExportMarkdown } from "./export-markdown.js";
import { launchLinkLabel } from "./session-takeover-view.js";
import { STOPPING_TURN_LABEL, STOP_TURN_LABEL } from "./stop-view.js";

interface SessionOverflowMenuProps {
	session: Session;
	displayName: string;
	allEvents: SessionEvent[];
	canStop: boolean;
	/** The menu item's words: "Stop turn" for a launched Claude, "Stop session" for Codex. */
	stopLabel: string;
	/** Why Stop is off for this viewer or host (not the owner, host offline), shown under the disabled item. */
	stopDisabledReason?: string | null;
	/** A stop is on its way: the item is off, with no sentence (the composer says it). */
	stopping?: boolean;
	/** A continued session's turn is running and this viewer may stop it (AGEN-119): a "Stop turn" item, above End session. */
	canStopTurn?: boolean;
	/** A Stop turn is on its way: the item is off. */
	stoppingTurn?: boolean;
	onStopTurn?: () => void;
	onJumpTop: () => void;
	onJumpBottom: () => void;
	onStop: () => void;
	/** Current layout: the trigger is a full touch target (44px below md, 32px above). */
	touchTarget?: boolean;
}

/**
 * Mobile-first overflow menu for secondary session actions. Keeps the
 * header top row tight on phones so messages have more vertical room.
 */
export function SessionOverflowMenu({
	session,
	displayName,
	allEvents,
	canStop,
	stopLabel,
	stopDisabledReason = null,
	stopping = false,
	canStopTurn = false,
	stoppingTurn = false,
	onStopTurn,
	onJumpTop,
	onJumpBottom,
	onStop,
	touchTarget = false,
}: SessionOverflowMenuProps) {
	const [open, setOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const navigate = useNavigate();
	const { copy } = useCopyFeedback();

	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLFieldSetElement>(null);
	const panelId = useId();
	const closeMenu = useCallback(() => setOpen(false), []);
	useDismiss(open, containerRef, closeMenu, triggerRef);
	useFocusFirstOnOpen(open, panelRef);

	/** Closes the menu and puts focus back on its button, so choosing an item never drops focus onto the page body. */
	function finish() {
		setOpen(false);
		triggerRef.current?.focus();
	}

	async function handleExport() {
		await copy(buildExportMarkdown(displayName, session, allEvents), "Session copied as Markdown");
		finish();
	}

	return (
		<div className="relative" ref={containerRef}>
			<button
				type="button"
				id="session-more-actions"
				ref={triggerRef}
				onClick={() => setOpen((v) => !v)}
				aria-label="More actions"
				aria-expanded={open}
				aria-controls={open ? panelId : undefined}
				className={
					touchTarget
						? "flex min-h-11 min-w-11 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:min-h-8 md:min-w-8"
						: "rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
				}
			>
				<svg
					className="w-4 h-4"
					aria-hidden="true"
					fill="none"
					viewBox="0 0 24 24"
					stroke="currentColor"
				>
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth={2}
						d="M12 5v.01M12 12v.01M12 19v.01"
					/>
				</svg>
			</button>
			{open && (
				<fieldset
					id={panelId}
					ref={panelRef}
					className="absolute right-0 top-full m-0 mt-1 z-30 min-w-[10rem] rounded-md border border-border bg-card px-0 shadow-lg py-1 text-xs"
				>
					<legend className="sr-only">More actions</legend>
					<MenuItem
						label="Jump to top"
						onClick={() => {
							onJumpTop();
							finish();
						}}
					/>
					<MenuItem
						label="Jump to bottom"
						onClick={() => {
							onJumpBottom();
							finish();
						}}
					/>
					<MenuItem label="Copy as Markdown" onClick={handleExport} />
					{session.managedSession?.launchRequestId && (
						<MenuItem
							label={launchLinkLabel(session.managedSession)}
							onClick={() => {
								navigate(`/launches/${session.managedSession?.launchRequestId}`);
								setOpen(false);
							}}
						/>
					)}
					<AnalysisConsentSwitch session={session} variant="menu" />
					{canStopTurn && onStopTurn && (
						<MenuItem
							label={stoppingTurn ? STOPPING_TURN_LABEL : STOP_TURN_LABEL}
							tall
							disabled={stoppingTurn}
							onClick={() => {
								onStopTurn();
								finish();
							}}
						/>
					)}
					{canStop && (
						<MenuItem
							label={stopLabel}
							tall={canStopTurn}
							tone="danger"
							disabledReason={stopDisabledReason}
							disabled={stopDisabledReason !== null || stopping}
							onClick={() => {
								onStop();
								finish();
							}}
						/>
					)}
				</fieldset>
			)}
		</div>
	);
}

export function MenuItem({
	label,
	onClick,
	tone = "default",
	disabled = false,
	disabledReason = null,
	tall = false,
}: {
	label: string;
	/** At least 44 px high: a touch target (the items beside Stop turn). */
	tall?: boolean;
	onClick: () => void;
	tone?: "default" | "danger";
	disabled?: boolean;
	/** The reason this item is off, said under it. */
	disabledReason?: string | null;
}) {
	const reasonId = useId();
	return (
		<>
			<button
				type="button"
				onClick={onClick}
				disabled={disabled}
				aria-describedby={disabledReason ? reasonId : undefined}
				className={`block w-full text-left px-3 py-1.5 hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent ${
					tall ? "min-h-[44px]" : ""
				} ${tone === "danger" ? "text-red-700 dark:text-red-300" : "text-foreground"}`}
			>
				{label}
			</button>
			{disabledReason ? (
				<p id={reasonId} className="px-3 pb-1.5 text-[11px] text-muted-foreground">
					{disabledReason}
				</p>
			) : null}
		</>
	);
}
