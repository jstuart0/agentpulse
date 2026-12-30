import { AlertTriangle, ArrowLeft, Check, Undo2, Wand2 } from "lucide-react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import type { OperationalStatus } from "../../../../shared/session-state.js";
import { RENAME_BLOCKED_REASON } from "../../../lib/session-action-access.js";
import type { SessionHostLabel } from "../../../lib/session-host.js";
import { formatDuration } from "../../../lib/utils.js";
import { ackActionLabel } from "../../../pages/dashboard-view-state.js";
import { AgentTypeBadge } from "../../AgentTypeBadge.js";
import { OwnerChip } from "../../OwnerChip.js";
import { SessionHostTag } from "../../SessionHostTag.js";
import { StatusBadge } from "../../StatusBadge.js";
import { TAB_TARGET_CLASS } from "../../Tabs.js";
import { InlineRename } from "../InlineRename.js";
import type { SessionHeaderProps } from "../SessionHeader.js";
import { SessionOverflowMenu } from "../SessionOverflowMenu.js";
import { stopControlLabel } from "../stop-view.js";
import { ActivityToolbar } from "./ActivityToolbar.js";
import { CurrentTabBar } from "./CurrentTabBar.js";

/** What `SessionHeader` works out once (access, state, why Stop is off) and hands to whichever layout draws it. */
export interface HeaderView {
	operationalStatus: OperationalStatus | "archived" | "failed";
	canStop: boolean;
	forkSession: boolean;
	canRename: boolean;
	hostLabel: SessionHostLabel | null;
	linkedProjectName: string | null;
	stopBlockedReason: string | null;
	stopDisabled: boolean;
	summaryAvailable: boolean;
	aiTabEnabled: boolean;
	instructionsLabel: string;
	toolsOffReason: string | null;
}

/** Targets of at least 44px below md and 32px above, text at 12px, on every control in this header. */
export const HEADER_BUTTON_CLASS = `inline-flex items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors ${TAB_TARGET_CLASS}`;
const ACK_TONE: Record<string, string> = {
	dismiss_error:
		"border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300 hover:bg-red-500/20",
	restore_error: "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
	default:
		"border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20",
};

/**
 * The Current layout's session header (UI usability campaign, H1): identity and state on one row with the
 * actions that matter now (acknowledge, End or Stop), everything rare in the overflow menu, then the one tab
 * bar and, on Activity, the toolbar. The tool count is on Overview, not here. State, data and handlers are
 * the page's: this file only draws them.
 */
export function CurrentSessionHeader(props: SessionHeaderProps & { view: HeaderView }) {
	const { session, displayName, view, headerRef, stopTurn = null, stopping = false } = props;
	// No "Mark as seen" while the page is about to do it itself (the button would turn into "Mark as unseen" under
	// the pointer a moment later), nor after it has: once it ran, the header offers "Mark as unseen"; after Undo,
	// "Mark as seen" is back.
	const ackAction =
		(props.autoAcknowledged || props.autoAckArmed) && props.ackAction?.kind === "mark_seen"
			? null
			: props.ackAction;
	const navigate = useNavigate();
	const note = props.permissionWaitNote || props.notOwnerNote;
	const ackTone = ackAction ? (ACK_TONE[ackAction.kind] ?? ACK_TONE.default) : "";

	return (
		<div
			ref={headerRef}
			id="session-header"
			data-session-header=""
			data-layout="current"
			tabIndex={-1}
			className="sticky top-0 z-10 flex-shrink-0 border-b border-border bg-background focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
		>
			<div className="flex items-center gap-2 px-3 py-1 md:gap-3 md:px-6">
				<button
					type="button"
					onClick={() => navigate("/")}
					aria-label="Back to dashboard"
					className={`flex flex-shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground ${TAB_TARGET_CLASS}`}
				>
					<ArrowLeft className="h-4 w-4" aria-hidden="true" />
				</button>
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
					<InlineRename
						sessionId={session.sessionId}
						currentName={displayName}
						nameSource={session.nameSource}
						nativeName={session.nativeName}
						agentType={session.agentType}
						onRenamed={props.onRename}
						onRefresh={props.onRefresh}
						renameBlockedReason={view.canRename ? null : RENAME_BLOCKED_REASON}
					/>
					<StatusBadge status={view.operationalStatus} className="flex-shrink-0" />
					<span className="hidden md:inline-flex">
						<AgentTypeBadge agentType={session.agentType} />
					</span>
					{props.ownerChip ? (
						<span className="inline-flex min-w-0">
							<OwnerChip chip={props.ownerChip} widthClass="max-w-[16rem]" />
						</span>
					) : null}
					{view.hostLabel ? (
						<SessionHostTag label={view.hostLabel} className="max-w-[16rem]" />
					) : null}
				</div>
				<div className="ml-auto flex flex-shrink-0 items-center gap-2">
					{ackAction ? (
						<button
							type="button"
							onClick={ackAction.onClick}
							className={`${HEADER_BUTTON_CLASS} ${ackTone}`}
						>
							{ackAction.kind === "dismiss_error" ? (
								<AlertTriangle className="h-3 w-3" aria-hidden="true" />
							) : ackAction.kind === "restore_error" ? (
								<Undo2 className="h-3 w-3" aria-hidden="true" />
							) : (
								<Check className="h-3 w-3" aria-hidden="true" />
							)}
							{ackActionLabel(ackAction.kind, ackAction.forOwnerName)}
						</button>
					) : null}
					{view.canStop ? (
						<button
							type="button"
							onClick={props.onStop}
							disabled={view.stopDisabled}
							aria-describedby={view.stopBlockedReason ? "stop-blocked-reason" : undefined}
							className={`${HEADER_BUTTON_CLASS} hidden border-red-500/30 bg-red-500/10 text-red-800 hover:bg-red-500/20 disabled:opacity-50 dark:text-red-300 md:inline-flex`}
						>
							{view.forkSession ? "End session" : "Stop"}
						</button>
					) : null}
					<SessionOverflowMenu
						session={session}
						displayName={displayName}
						allEvents={props.allEvents}
						canStop={view.canStop}
						stopLabel={stopControlLabel(session)}
						stopDisabledReason={view.stopBlockedReason}
						stopping={stopping}
						canStopTurn={stopTurn?.available === true}
						stoppingTurn={stopTurn?.inFlight === true}
						onStopTurn={stopTurn?.onStop}
						onJumpTop={props.onJumpTop}
						onJumpBottom={props.onJumpBottom}
						onStop={props.onStop}
						touchTarget
					/>
				</div>
			</div>

			<div className="hidden flex-wrap items-center gap-x-3 gap-y-0.5 px-3 pb-1 text-xs text-muted-foreground md:flex md:px-6 md:pl-[3.75rem]">
				{session.cwd ? <span className="truncate">{session.cwd.split("/").pop()}</span> : null}
				<span>{formatDuration(session.startedAt)}</span>
				{session.gitBranch ? <span className="font-mono">{session.gitBranch}</span> : null}
				{view.linkedProjectName ? (
					<NavLink to="/projects" className="hover:text-foreground">
						{view.linkedProjectName}
					</NavLink>
				) : null}
				{typeof session.metadata?.askThreadId === "string" ? (
					<Link
						to={`/ask?thread=${encodeURIComponent(session.metadata.askThreadId)}`}
						className="inline-flex items-center gap-1 hover:text-foreground"
						title="Open the Ask conversation that launched this session"
					>
						<Wand2 className="h-3 w-3" aria-hidden="true" />
						from Ask
					</Link>
				) : null}
			</div>

			{note || view.stopBlockedReason ? (
				<p className="px-3 pb-1 text-xs text-foreground md:px-6 md:pl-[3.75rem]">
					{note}
					{view.stopBlockedReason ? (
						<span id="stop-blocked-reason" className="ml-2 text-muted-foreground">
							{view.stopBlockedReason}
						</span>
					) : null}
				</p>
			) : null}

			<CurrentTabBar
				active={props.workspaceTab}
				onSelect={props.onSelectTab}
				instructionsLabel={view.instructionsLabel}
				hasLaunch={Boolean(session.managedSession?.launchRequestId)}
				aiTabEnabled={view.aiTabEnabled}
				summaryAvailable={view.summaryAvailable}
				summaryBadge={props.summaryBadge}
			/>
			{props.workspaceTab === "activity" ? (
				<ActivityToolbar
					mode={props.mode}
					onModeChange={props.onModeChange}
					showSystem={props.showSystem}
					showTools={props.showTools}
					showNoisyTools={props.showNoisyTools}
					onToggleSystem={props.onToggleSystem}
					onToggleTools={props.onToggleTools}
					onToggleNoisyTools={props.onToggleNoisyTools}
					toolsOffReason={view.toolsOffReason}
					allEvents={props.allEvents}
				/>
			) : null}
		</div>
	);
}
