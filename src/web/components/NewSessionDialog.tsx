import { useEffect, useId, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { LAUNCHABLE_AGENT_TYPES } from "../../shared/constants.js";
import {
	APPROVAL_CHOICES,
	CODEX_SANDBOX_CHOICES,
	PROMPT_MAX_CHARS,
	QUICK_LAUNCH_MODES,
	SESSION_NAME_MAX_CHARS,
} from "../../shared/quick-launch.js";
import type {
	ApprovalPolicy,
	LaunchMode,
	LaunchRequestStatus,
	LaunchableAgentType,
	SandboxMode,
} from "../../shared/types.js";
import { useHostLabel } from "../hooks/useHostLabel.js";
import { pathExample, useQuickLaunch } from "../hooks/useQuickLaunch.js";
import { cn } from "../lib/utils.js";
import { useUsersStore } from "../stores/users-store.js";
import { ChoiceGroup } from "./ChoiceGroup.js";
import { DialogFooter, FIELD_CONTROL, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./DialogParts.js";
import { DialogShell } from "./DialogShell.js";
import { EffectivePrivilegesSummary } from "./templates/EffectivePrivilegesSummary.js";
import { formatLaunchTime } from "./templates/utils.js";

const DESCRIPTION = "Starts an agent on one of your hosts. Nothing runs until you press Start.";
const MAX_CHOICE_HOSTS = 8;

const AGENT_LABELS: Record<LaunchableAgentType, string> = {
	claude_code: "Claude Code",
	codex_cli: "Codex",
};
const MODE_LABELS: Record<LaunchMode, string> = {
	headless: "Headless task",
	interactive_terminal: "Interactive terminal",
	managed_codex: "Managed Codex",
};
const APPROVAL_LABELS: Record<string, string> = {
	untrusted: "Ask before running commands",
	default: "Agent default",
};
/** Interactive Claude asks in the host's terminal, where the person sits, not in AgentPulse. */
const INTERACTIVE_CLAUDE_APPROVAL_LABELS: Record<string, string> = {
	...APPROVAL_LABELS,
	untrusted: "Ask in the host's terminal first",
};
const LAUNCH_STATUS_LABELS: Record<LaunchRequestStatus, string> = {
	draft: "Draft",
	queued: "Queued",
	validated: "Checked",
	rejected: "Rejected",
	launching: "Starting",
	awaiting_session: "Waiting for the session",
	running: "Running",
	completed: "Finished",
	failed: "Failed",
	cancelled: "Cancelled",
};
const SANDBOX_LABELS: Record<string, string> = {
	"workspace-write": "Keep file changes inside the directory",
	"read-only": "Can't change files",
	default: "Agent default",
};
const OPTION_DEFAULT = "default";

const NOTE_TONE = "text-amber-800 dark:text-amber-300";
const ERROR_TONE = "text-red-700 dark:text-red-400";
const WARN_BOX =
	"rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200";
const ERROR_BOX =
	"rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300";

function Ack({
	checked,
	onChange,
	disabled,
	children,
}: {
	checked: boolean;
	onChange: (v: boolean) => void;
	disabled: boolean;
	children: React.ReactNode;
}) {
	return (
		<label className={cn("flex min-h-[44px] items-start gap-2 text-sm md:min-h-0", NOTE_TONE)}>
			<input
				type="checkbox"
				className="mt-1"
				checked={checked}
				disabled={disabled}
				onChange={(e) => onChange(e.target.checked)}
			/>
			<span>{children}</span>
		</label>
	);
}

export function NewSessionDialog({
	onClose,
	fallbackFocusId,
}: {
	onClose: () => void;
	fallbackFocusId?: string;
}) {
	const navigate = useNavigate();
	const q = useQuickLaunch();
	const hostLabel = useHostLabel();
	const lookup = useUsersStore((s) => s.lookup);
	const ids = {
		agent: useId(),
		directory: useId(),
		datalist: useId(),
		prompt: useId(),
		name: useId(),
		reasons: useId(),
		hostSelect: useId(),
		promptHelp: useId(),
		footerNote: useId(),
	};
	const errorRef = useRef<HTMLDivElement>(null);
	const recentRef = useRef<HTMLDivElement>(null);
	const restoredRef = useRef<HTMLParagraphElement>(null);
	const wasRetrying = useRef(false);
	const directoryRef = useRef<HTMLInputElement>(null);
	const advancedRef = useRef<HTMLDetailsElement>(null);
	const focusDirectoryAfterEdit = useRef(false);
	const { form, locked, submitting } = q;
	const hostsReady = q.hosts.phase === "ready";
	const body = q.pending?.body ?? null;
	const shownCwd = body ? body.template.cwd : form.cwd.trim();
	const shownHost = body ? q.supervisors.find((s) => s.id === body.requestedSupervisorId) : q.host;

	useEffect(() => {
		if (q.submitError && !locked) errorRef.current?.focus();
	}, [q.submitError, locked]);

	// The notice about a launch that may not have started is the first thing read, on arrival and after every
	// failed Start again (the button that had focus was disabled while sending, so focus would fall to the page).
	const pendingBoxShown =
		hostsReady && (q.phase === "maybe_stored" || q.phase === "restored" || locked);
	// biome-ignore lint/correctness/useExhaustiveDependencies: failedSends is the signal to focus again
	useEffect(() => {
		if (pendingBoxShown) restoredRef.current?.focus();
	}, [pendingBoxShown, q.failedSends]);

	// Once the hosts are in, the directory is the next thing to fill, unless the person already moved on.
	useEffect(() => {
		if (!hostsReady || locked) return;
		const active = document.activeElement;
		const onControl =
			active instanceof HTMLElement &&
			["INPUT", "TEXTAREA", "SELECT", "BUTTON", "SUMMARY"].includes(active.tagName);
		if (!onControl) directoryRef.current?.focus();
	}, [hostsReady, locked]);

	// After "Edit" the form is editable again and the button that was focused is gone.
	useEffect(() => {
		if (!locked && focusDirectoryAfterEdit.current) {
			focusDirectoryAfterEdit.current = false;
			directoryRef.current?.focus();
		}
	}, [locked]);

	// A Retry that worked moves focus to the list it filled, since the button that had it is gone.
	useEffect(() => {
		if (q.recentLaunchesRetrying) wasRetrying.current = true;
		else if (wasRetrying.current) {
			wasRetrying.current = false;
			if (!q.recentLaunchesError) recentRef.current?.focus();
		}
	}, [q.recentLaunchesRetrying, q.recentLaunchesError]);

	// The acknowledgement can sit in Advanced: open it when one is needed so it can't be missed.
	const ackInAdvanced =
		q.needsAgentDefaultAck && !(form.agentType === "claude_code" && form.launchMode === "headless");
	useEffect(() => {
		if (ackInAdvanced && advancedRef.current) advancedRef.current.open = true;
	}, [ackInAdvanced]);

	async function start() {
		const launch = await q.submit();
		if (launch) {
			onClose();
			navigate(`/launches/${launch.id}`, { state: { focusHeading: true } });
		}
	}

	const hostOwnerName = q.host?.ownerUserId
		? (lookup(q.host.ownerUserId)?.displayName ?? "another person")
		: null;

	let announce = "";
	if (q.previewError) announce = `Can't start: ${q.previewError}`;
	else if (q.cwdReason && q.reasons[0] === q.cwdReason) announce = q.cwdReason;
	else if (q.previewSettled) {
		if (q.hostErrors.length > 0) announce = `Can't start: ${q.hostErrors[0]}`;
		else if (q.canStart || locked) announce = "Checked. Ready to start.";
		else announce = `Can't start: ${q.reasons[0] ?? ""}`;
	}

	const header = (
		<h2 id="new-session-title" className="text-base font-semibold text-foreground">
			New session
		</h2>
	);

	let content: React.ReactNode;
	if (q.hosts.phase === "loading") {
		content = <output className="block text-sm text-muted-foreground">Loading your hosts…</output>;
	} else if (q.hosts.phase === "error") {
		content = (
			<div className="space-y-3">
				<p role="alert" className="text-sm text-red-700 dark:text-red-400">
					{q.hosts.message}
				</p>
				<button
					type="button"
					className={SECONDARY_BUTTON}
					aria-busy={q.hostsRetrying}
					onClick={() => void q.retryHosts()}
				>
					{q.hostsRetrying ? "Retrying…" : "Retry"}
				</button>
			</div>
		);
	} else if (q.liveHosts.length === 0 && !locked) {
		content = (
			<div className="space-y-2 text-sm text-foreground">
				<p>No host is connected, so there's nowhere to start a session.</p>
				{q.supervisors.length > 0 && (
					<ul className="list-disc pl-5 text-muted-foreground">
						{q.supervisors.map((s) => (
							<li key={s.id}>
								{hostLabel(s)} is {s.status}
							</li>
						))}
					</ul>
				)}
				<Link to="/hosts" className="text-primary underline" onClick={onClose}>
					Open Hosts
				</Link>
			</div>
		);
	} else {
		const hostOptions = q.liveHosts.map((s) => ({ value: s.id, label: hostLabel(s) }));
		content = (
			<div className="space-y-4">
				{q.phase === "maybe_stored" || q.phase === "restored" || locked ? (
					<div className={WARN_BOX} data-testid="maybe-stored">
						<p
							key={q.failedSends}
							ref={restoredRef}
							role="alert"
							tabIndex={-1}
							className="focus:outline-none"
						>
							{q.submitError ?? q.pendingNotice}
						</p>
						<div className="mt-2">
							<div ref={recentRef} tabIndex={-1} className="font-medium focus:outline-none">
								Your recent launches
							</div>
							{q.recentLaunchesError ? (
								<p>
									Couldn't load them.{" "}
									<button
										type="button"
										className="underline"
										aria-busy={q.recentLaunchesRetrying}
										onClick={() => void q.retryRecentLaunches()}
									>
										{q.recentLaunchesRetrying ? "Retrying…" : "Retry"}
									</button>
								</p>
							) : q.recentLaunches === null ? (
								<p>Loading…</p>
							) : q.recentLaunches.length === 0 ? (
								<p>None yet, so this request didn't arrive. Press Start again to send it.</p>
							) : (
								<ul className="mt-1 space-y-1">
									{q.recentLaunches.map((l) => (
										<li key={l.id}>
											<Link className="underline" to={`/launches/${l.id}`} onClick={onClose}>
												{AGENT_LABELS[l.agentType]} · {l.cwd} · {LAUNCH_STATUS_LABELS[l.status]} ·{" "}
												{formatLaunchTime(l.createdAt)}
											</Link>
											{l.metadata?.clientRequestId === q.pendingRequestId && " (this request)"}
										</li>
									))}
								</ul>
							)}
						</div>
						<button
							type="button"
							className={cn(
								SECONDARY_BUTTON,
								"mt-3 border-amber-500 dark:border-amber-300/60 dark:text-amber-100",
							)}
							onClick={() => {
								focusDirectoryAfterEdit.current = true;
								q.discardPending();
							}}
						>
							Edit (sends a new request)
						</button>
					</div>
				) : null}

				<ChoiceGroup
					disabled={locked}
					legend="Agent"
					value={form.agentType}
					options={LAUNCHABLE_AGENT_TYPES.map((a) => ({ value: a, label: AGENT_LABELS[a] }))}
					onChange={(agentType) => q.update({ agentType })}
				/>

				{q.liveHosts.length > 1 ? (
					<div className="space-y-2">
						{q.liveHosts.length <= MAX_CHOICE_HOSTS ? (
							<ChoiceGroup
								disabled={locked}
								legend="Host"
								value={form.hostId || null}
								options={hostOptions}
								onChange={(hostId) => q.update({ hostId })}
							/>
						) : (
							<div>
								<label htmlFor={ids.hostSelect} className="mb-1.5 block text-sm text-foreground">
									Host
								</label>
								<select
									id={ids.hostSelect}
									className={FIELD_CONTROL}
									value={form.hostId}
									disabled={locked}
									onChange={(e) => q.update({ hostId: e.target.value })}
								>
									{hostOptions.map((o) => (
										<option key={o.value} value={o.value}>
											{o.label}
										</option>
									))}
								</select>
							</div>
						)}
					</div>
				) : (
					shownHost && <p className="text-sm text-foreground">Runs on {hostLabel(shownHost)}</p>
				)}
				{q.hostReason && <p className={cn("text-xs", NOTE_TONE)}>{q.hostReason}</p>}
				{q.needsForeignAck && (
					<Ack checked={q.foreignHostAck} onChange={q.setForeignHostAck} disabled={locked}>
						{hostOwnerName
							? `Start this on ${hostOwnerName}'s machine.`
							: "Start this on an unassigned machine."}
					</Ack>
				)}

				{q.oldHost && (
					<p className={cn("text-sm font-medium", NOTE_TONE)}>
						Update the supervisor on {q.host ? hostLabel(q.host) : "that host"}. Until then, it can
						only run with{" "}
						{form.agentType === "claude_code" && form.launchMode === "headless"
							? "Use my Claude settings"
							: "Agent default"}
						.
					</p>
				)}

				<div>
					<label htmlFor={ids.directory} className="mb-1.5 block text-sm text-foreground">
						Directory
					</label>
					<input
						id={ids.directory}
						ref={directoryRef}
						className={FIELD_CONTROL}
						list={ids.datalist}
						value={form.cwd}
						readOnly={locked}
						autoComplete="off"
						spellCheck={false}
						placeholder={pathExample(q.host?.platform)}
						aria-describedby={ids.reasons}
						onChange={(e) => q.update({ cwd: e.target.value })}
					/>
					<datalist id={ids.datalist}>
						{q.suggestions.map((s) => (
							<option key={s.value} value={s.value} label={s.label} />
						))}
					</datalist>
					{q.projectsError && (
						<p className="mt-1 text-xs text-muted-foreground">Couldn't load your projects.</p>
					)}
				</div>

				{form.agentType === "claude_code" && form.launchMode === "headless" && (
					<div className="space-y-2">
						<ChoiceGroup
							disabled={locked}
							legend="Permissions"
							value={form.approvalPolicy === null ? OPTION_DEFAULT : "untrusted"}
							options={[
								{ value: "untrusted", label: "Restricted run" },
								{ value: OPTION_DEFAULT, label: "Use my Claude settings" },
							]}
							onChange={(v) =>
								q.update({ approvalPolicy: v === OPTION_DEFAULT ? null : "untrusted" })
							}
						/>
						{q.lines.approval && <p className="text-xs text-foreground">{q.lines.approval}</p>}
						{form.approvalPolicy === null && (
							<Ack checked={q.agentDefaultAck} onChange={q.setAgentDefaultAck} disabled={locked}>
								I understand this uses the host's own settings, which can allow more.
							</Ack>
						)}
					</div>
				)}

				<div>
					<label htmlFor={ids.prompt} className="mb-1.5 block text-sm text-foreground">
						First prompt (optional)
					</label>
					<textarea
						id={ids.prompt}
						className={cn(FIELD_CONTROL, "min-h-[96px]")}
						value={form.prompt}
						readOnly={locked}
						maxLength={PROMPT_MAX_CHARS}
						aria-describedby={ids.promptHelp}
						onChange={(e) => q.update({ prompt: e.target.value })}
						onKeyDown={(e) => {
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								void start();
							}
						}}
					/>
					<p id={ids.promptHelp} className="mt-1 text-xs text-muted-foreground">
						{q.emptyPromptHelp}
					</p>
				</div>

				<details ref={advancedRef} className="rounded-md border border-border p-3">
					<summary className="cursor-pointer text-sm text-foreground">Advanced</summary>
					<div className="mt-3 space-y-4">
						<div>
							<label htmlFor={ids.name} className="mb-1.5 block text-sm text-foreground">
								Session name
							</label>
							<input
								id={ids.name}
								className={FIELD_CONTROL}
								value={form.sessionName}
								readOnly={locked}
								maxLength={SESSION_NAME_MAX_CHARS}
								onChange={(e) => q.update({ sessionName: e.target.value })}
							/>
						</div>
						{QUICK_LAUNCH_MODES[form.agentType].length > 1 && (
							<ChoiceGroup
								disabled={locked}
								legend="Launch mode"
								value={form.launchMode}
								options={QUICK_LAUNCH_MODES[form.agentType].map((m) => ({
									value: m,
									label: MODE_LABELS[m],
								}))}
								onChange={(launchMode) => q.update({ launchMode })}
							/>
						)}
						{!(form.agentType === "claude_code" && form.launchMode === "headless") && (
							<ChoiceGroup
								disabled={locked}
								legend="Approval"
								value={form.approvalPolicy ?? OPTION_DEFAULT}
								options={APPROVAL_CHOICES.map((c) => ({
									value: c ?? OPTION_DEFAULT,
									label:
										(form.agentType === "claude_code"
											? INTERACTIVE_CLAUDE_APPROVAL_LABELS
											: APPROVAL_LABELS)[c ?? OPTION_DEFAULT] ?? "",
								}))}
								onChange={(v) =>
									q.update({
										approvalPolicy: v === OPTION_DEFAULT ? null : (v as ApprovalPolicy),
									})
								}
							/>
						)}
						{form.agentType === "codex_cli" && (
							<ChoiceGroup
								disabled={locked}
								legend="Codex sandbox"
								value={form.sandboxMode ?? OPTION_DEFAULT}
								options={CODEX_SANDBOX_CHOICES.map((c) => ({
									value: c ?? OPTION_DEFAULT,
									label: SANDBOX_LABELS[c ?? OPTION_DEFAULT] ?? "",
								}))}
								onChange={(v) =>
									q.update({
										sandboxMode: v === OPTION_DEFAULT ? null : (v as SandboxMode),
									})
								}
							/>
						)}
						{ackInAdvanced && (
							<Ack checked={q.agentDefaultAck} onChange={q.setAgentDefaultAck} disabled={locked}>
								I understand this uses the host's own settings, which can allow more.
							</Ack>
						)}
					</div>
				</details>

				<section className="space-y-2" aria-label="Summary">
					<p className="text-sm text-foreground">
						{shownCwd
							? `Runs in ${shownCwd}${shownHost ? ` on ${hostLabel(shownHost)}` : ""}`
							: "Enter a directory to see what will run."}
					</p>
					{q.preview?.effectivePrivileges && (
						<EffectivePrivilegesSummary effective={q.preview.effectivePrivileges} lines={q.lines} />
					)}
					<div id={ids.reasons} className="space-y-1 text-xs">
						{q.warnings.map((w) => (
							<p key={w} className={NOTE_TONE}>
								Note: {w}
							</p>
						))}
						{q.notes.map((w) => (
							<p key={w} className="text-muted-foreground">
								{w}
							</p>
						))}
						{q.hostErrors.length > 0 && (
							<ul className="space-y-1">
								{q.hostErrors.map((e) => (
									<li key={e} className={ERROR_TONE}>
										Can't start: {e}
									</li>
								))}
							</ul>
						)}
						{q.previewError && <p className={ERROR_TONE}>Can't start: {q.previewError}</p>}
					</div>
				</section>

				<output aria-live="polite" className="sr-only">
					{announce}
				</output>

				{q.submitError && !locked && (
					<div ref={errorRef} role="alert" tabIndex={-1} className={ERROR_BOX}>
						{q.submitError}
					</div>
				)}
			</div>
		);
	}

	const note =
		!locked && q.reasons[0] ? (
			<p id={ids.footerNote} className="text-xs text-muted-foreground md:mr-auto">
				{q.reasons[0]}
			</p>
		) : null;

	return (
		<DialogShell
			labelledBy="new-session-title"
			describedBy="new-session-desc"
			size="wide"
			onClose={submitting ? undefined : onClose}
			fallbackFocusId={fallbackFocusId}
		>
			<form
				className="flex min-h-0 flex-1 flex-col"
				onSubmit={(e) => {
					e.preventDefault();
					void start();
				}}
			>
				<div className="flex-1 space-y-3 p-5 md:p-6">
					{header}
					<p id="new-session-desc" className="text-sm text-hint">
						{DESCRIPTION}
					</p>
					{content}
				</div>
				<DialogFooter note={note}>
					<button
						type="button"
						className={SECONDARY_BUTTON}
						onClick={onClose}
						disabled={submitting}
					>
						Cancel
					</button>
					<button
						type="submit"
						className={PRIMARY_BUTTON}
						disabled={!q.canStart}
						aria-describedby={note ? `${ids.reasons} ${ids.footerNote}` : ids.reasons}
					>
						{submitting ? "Starting…" : q.checking ? "Checking…" : locked ? "Start again" : "Start"}
					</button>
				</DialogFooter>
			</form>
		</DialogShell>
	);
}
