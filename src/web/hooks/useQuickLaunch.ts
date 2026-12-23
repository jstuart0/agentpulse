import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	EMPTY_PROMPT_HELP,
	PENDING_TTL_MS,
	type PendingAttempt,
	type PendingStorage,
	QUICK_LAUNCH_INFO_WARNINGS,
	QUICK_LAUNCH_PRIVILEGE_DEFAULTS,
	QUICK_LAUNCH_SUPPRESSED_WARNINGS,
	type QuickLaunchBody,
	type QuickLaunchForm,
	RECENT_LAUNCHES_MAX,
	buildQuickLaunchBody,
	buildQuickPreviewBody,
	classifyCreateOutcome,
	clearPending,
	defaultHostId,
	defaultQuickLaunchForm,
	defaultQuickLaunchMode,
	directorySuggestions,
	fingerprintContent,
	formFromBody,
	newQuickLaunchId,
	orderHosts,
	previewMatchesForm,
	privilegeLabel,
	readPending,
	writePending,
} from "../../shared/quick-launch.js";
import type {
	LaunchRequest,
	LaunchableAgentType,
	SupervisorRecord,
	TemplatePreview,
} from "../../shared/types.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { api } from "../lib/api.js";
import { createRequestOrder } from "../lib/request-order.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUserStore } from "../stores/user-store.js";
import { useHostLabel } from "./useHostLabel.js";
import { useOwnershipUi } from "./useOwnershipUi.js";

export const PREVIEW_DEBOUNCE_MS = 250;
export const CHECKING_DELAY_MS = 400;
const OLD_HOST_MARKER = "older supervisor";
const HOST_NOT_CONNECTED = "Selected host is not connected.";

export const CHANGED_REQUEST_MESSAGE =
	"This request changed since you first pressed Start. Press Start to send it as a new launch.";
export const MAYBE_STORED_MESSAGE =
	"We didn't hear back, so it may have started. Press Start again: it sends the same request and won't start a second one. Your recent launches are listed below if you want to check.";

export const MAYBE_STORED_UNSAVED_MESSAGE =
	"We didn't hear back, so it may have started. Press Start again: it sends the same request and won't start a second one, as long as you stay on this page. This browser couldn't save the request, so starting again after a reload may start a second session. Check your recent launches first.";

export const HOST_CANT_RUN_REASON = "This host can't run it. See the errors above.";

const ID_WORDS: Record<string, string> = {
	claude_code: "Claude Code",
	codex_cli: "Codex",
	headless: "Headless task",
	interactive_terminal: "Interactive terminal",
	managed_codex: "Managed Codex",
};
/** A full-path example in the host's own style. */
export function pathExample(platform: string | undefined): string {
	if (platform === "win32") return "C:\\work\\project";
	if (platform === "darwin") return "/Users/you/project";
	return "/home/you/project";
}

const NOT_FULL_PATH = "Not a full path on";
const OUTSIDE_ROOTS = "Working directory is outside the supervisor's trusted roots.";

/** The server's host error in words a person reads: ids as the dialog's names, and the roots error names the roots. */
export function friendlyHostError(
	error: string,
	cwd: string,
	hostName: string,
	trustedRoots: readonly string[],
	defaultOption = "Agent default",
): string {
	if (error.includes(OLD_HOST_MARKER)) {
		return `${hostName} is running an older supervisor that can't apply these settings. Update it, or choose "${defaultOption}".`;
	}
	if (error.startsWith(OUTSIDE_ROOTS)) {
		const hint = error.slice(OUTSIDE_ROOTS.length).trim();
		return `${cwd} isn't inside a directory ${hostName} allows (${trustedRoots.join(", ") || "none set"}).${hint ? ` ${hint}` : ""}`;
	}
	return error.replace(
		/\b(claude_code|codex_cli|headless|interactive_terminal|managed_codex)\b/g,
		(m) => ID_WORDS[m] ?? m,
	);
}

export type HostsLoad =
	| { phase: "loading" }
	| { phase: "error"; message: string }
	| { phase: "ready"; supervisors: SupervisorRecord[] };

interface Remembered {
	form: QuickLaunchForm;
}

/** D15: the form lives in module memory for the page's life. Cleared after a stored launch and on sign-out. */
let remembered: Remembered | null = null;

/**
 * Pending attempts the browser wouldn't keep (storage full, blocked, or absent), per viewer, for this page's
 * life: closing and reopening the dialog still finds the request, so Start again reuses its id. A reload loses it.
 */
const unsaved = new Map<string, PendingAttempt>();

function readAnyPending(
	storage: PendingStorage | null,
	viewer: string,
	now: number,
): { entry: PendingAttempt; saved: boolean } | null {
	const stored = storage ? readPending(storage, viewer, now) : null;
	if (stored) return { entry: stored, saved: true };
	const held = unsaved.get(viewer);
	if (held && now - held.savedAt < PENDING_TTL_MS) return { entry: held, saved: false };
	unsaved.delete(viewer);
	return null;
}

function clearAnyPending(storage: PendingStorage | null, viewer: string): void {
	if (storage) clearPending(storage, viewer);
	unsaved.delete(viewer);
}

/** Is there a launch that may not have started? Read by the dashboard's reminder. */
export function hasPendingQuickLaunch(
	viewer: string,
	storage: PendingStorage | null = sessionStorageOrNull(),
	now = Date.now(),
): boolean {
	return readAnyPending(storage, viewer, now) !== null;
}

export function forgetQuickLaunchMemory(): void {
	remembered = null;
	unsaved.clear();
}

function sessionStorageOrNull(): PendingStorage | null {
	try {
		return typeof window === "undefined" ? null : (window.sessionStorage ?? null);
	} catch {
		return null;
	}
}

export interface QuickLaunchOptions {
	/** Where a pending attempt is kept. Defaults to the browser's sessionStorage; null keeps none. */
	storage?: PendingStorage | null;
	now?: () => number;
}

type Phase = "idle" | "submitting" | "maybe_stored" | "restored";

export function useQuickLaunch(options: QuickLaunchOptions = {}) {
	const storage = options.storage === undefined ? sessionStorageOrNull() : options.storage;
	const now = options.now ?? Date.now;
	const ui = useOwnershipUi();
	const userId = useUserStore((s) => s.userId);
	const userLoaded = useUserStore((s) => s.loaded);
	const hostLabel = useHostLabel();
	const viewer = userId ?? "anon";
	// The mode itself is read only by useOwnershipUi: team copy on means team, and a viewer
	// that hasn't loaded yet is treated as team (owners shown, acknowledgement required).
	const instanceMode = ui.showHostOwner ? "team" : userLoaded ? "solo" : "unknown";

	const [hosts, setHosts] = useState<HostsLoad>({ phase: "loading" });
	const [projects, setProjects] = useState<Array<{ name: string; cwd?: string | null }>>([]);
	const [projectsError, setProjectsError] = useState(false);
	const [hostReason, setHostReason] = useState<string | null>(null);
	const [preview, setPreview] = useState<TemplatePreview | null>(null);
	const [previewError, setPreviewError] = useState("");
	const [previewedCwd, setPreviewedCwd] = useState("");
	const [previewPending, setPreviewPending] = useState(false);
	const [checking, setChecking] = useState(false);
	const [agentDefaultAck, setAgentDefaultAck] = useState(false);
	const [foreignHostAck, setForeignHostAck] = useState(false);
	const [phase, setPhase] = useState<Phase>("idle");
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [created, setCreated] = useState<LaunchRequest | null>(null);
	const [recent, setRecent] = useState<LaunchRequest[] | null>(null);
	const [recentError, setRecentError] = useState(false);
	// False when the browser refused to keep the pending request, so a reload can't be promised safe.
	const restoredAtMount = useRef(readAnyPending(storage, viewer, now()));
	const [savedDurably, setSavedDurably] = useState(restoredAtMount.current?.saved ?? true);
	// Counts failed sends, so the dialog can put the alert back in front of the person each time.
	const [failedSends, setFailedSends] = useState(0);

	const attempt = useRef<PendingAttempt | null>(null);
	const keyRef = useRef<{ content: string; id: string } | null>(null);
	const submitting = useRef(false);
	const previewOrder = useRef(createRequestOrder());
	const sessions = useSessionStore((s) => s.sessions);

	// A pending attempt from before a reload comes back locked.
	const [pending, setPending] = useState<PendingAttempt | null>(() => {
		attempt.current = restoredAtMount.current?.entry ?? null;
		return attempt.current;
	});
	const locked = pending !== null;
	// A restored attempt rebuilds the whole form from the stored body, so the summary and a later Edit start from what was sent.
	const [form, setForm] = useState<QuickLaunchForm>(() =>
		pending ? formFromBody(pending.body) : (remembered?.form ?? defaultQuickLaunchForm()),
	);
	useEffect(() => {
		if (pending && phase === "idle") setPhase("restored");
	}, [pending, phase]);

	const [hostsRetrying, setHostsRetrying] = useState(false);
	const loadHosts = useCallback(async () => {
		// A retry keeps the error and its Retry button on screen (marked busy) so focus isn't dropped.
		setHosts((h) => (h.phase === "error" ? h : { phase: "loading" }));
		setHostsRetrying(true);
		try {
			const res = await api.getSupervisors();
			setHosts({ phase: "ready", supervisors: res.supervisors });
		} catch (err) {
			setHosts({ phase: "error", message: plainErrorMessage(err) });
		} finally {
			setHostsRetrying(false);
		}
	}, []);

	useEffect(() => {
		void loadHosts();
		api
			.listProjects()
			.then((res) => setProjects(res.projects))
			.catch(() => setProjectsError(true));
	}, [loadHosts]);

	// The host is chosen once, when the list is ready; never from a preview, never moved afterwards.
	const hostChosen = useRef(false);
	useEffect(() => {
		if (hosts.phase !== "ready" || hostChosen.current) return;
		hostChosen.current = true;
		if (pending) return;
		const choice = defaultHostId(
			hosts.supervisors,
			userId,
			instanceMode,
			remembered?.form.hostId || null,
			hostLabel,
		);
		setHostReason(choice.reason ?? null);
		setForm((f) => ({ ...f, hostId: choice.id ?? "" }));
	}, [hosts, pending, userId, instanceMode, hostLabel]);

	const supervisors = hosts.phase === "ready" ? hosts.supervisors : [];
	const host = supervisors.find((s) => s.id === form.hostId) ?? null;
	const liveHosts = useMemo(
		() =>
			orderHosts(
				supervisors.filter((s) => s.status === "connected"),
				userId,
				instanceMode,
				hostLabel,
			),
		[supervisors, userId, instanceMode, hostLabel],
	);

	// Remember the form (not the acknowledgements) while the dialog is open.
	useEffect(() => {
		if (!locked) remembered = { form };
	}, [form, locked]);

	const resetAcks = useCallback(() => {
		setAgentDefaultAck(false);
		setForeignHostAck(false);
	}, []);

	const update = useCallback(
		(patch: Partial<QuickLaunchForm>) => {
			if (locked) return;
			setForm((f) => {
				let next = { ...f, ...patch };
				if (patch.agentType && patch.agentType !== f.agentType) {
					next = {
						...next,
						launchMode: defaultQuickLaunchMode(patch.agentType),
						...QUICK_LAUNCH_PRIVILEGE_DEFAULTS[patch.agentType as LaunchableAgentType],
					};
				}
				return next;
			});
			if (
				patch.agentType !== undefined ||
				patch.hostId !== undefined ||
				patch.approvalPolicy !== undefined ||
				patch.sandboxMode !== undefined ||
				patch.launchMode !== undefined
			) {
				resetAcks();
			}
			if (patch.hostId !== undefined) setHostReason(null);
			setSubmitError(null);
		},
		[locked, resetAcks],
	);

	// Preview: debounced, applied in order.
	useEffect(() => {
		if (locked) return;
		if (!form.cwd.trim() || !form.hostId) {
			previewOrder.current.markApplied();
			setPreview(null);
			setPreviewError("");
			setPreviewPending(false);
			return;
		}
		setPreviewPending(true);
		const timer = setTimeout(() => {
			const ticket = previewOrder.current.begin();
			api
				.previewTemplate(buildQuickPreviewBody(form))
				.then((raw) => {
					if (!ticket.claim()) return;
					setPreview(raw as TemplatePreview);
					setPreviewedCwd(form.cwd.trim());
					setPreviewError("");
					setPreviewPending(false);
				})
				.catch((err) => {
					if (!ticket.peek()) return;
					setPreview(null);
					setPreviewError(plainErrorMessage(err));
					setPreviewPending(false);
				});
		}, PREVIEW_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [form, locked]);

	// "Checking…" only once a check has been pending for a while.
	useEffect(() => {
		if (!previewPending) {
			setChecking(false);
			return;
		}
		const timer = setTimeout(() => setChecking(true), CHECKING_DELAY_MS);
		return () => clearTimeout(timer);
	}, [previewPending]);

	const previewSettled = !previewPending && preview !== null && previewMatchesForm(preview, form);
	// A host's verdict is shown only for the preview that matches the form now, never a stale one's.
	const hostRow = useMemo(
		() =>
			previewSettled
				? (preview?.hostCompatibility.find((row) => row.supervisorId === form.hostId) ?? null)
				: null,
		[previewSettled, preview, form.hostId],
	);

	// The server resolved a directory that isn't a full path against its own: say so, don't recompute the rule here.
	const typedCwd = form.cwd.trim();
	const cwdRewritten =
		!previewPending &&
		preview !== null &&
		previewedCwd === typedCwd &&
		typedCwd !== "" &&
		preview.normalizedTemplate.cwd !== typedCwd;
	let cwdReason: string | null = null;
	if (cwdRewritten) {
		const example = pathExample(host?.platform);
		cwdReason = typedCwd.startsWith("~")
			? `Write the full path instead of ~, for example ${example}.`
			: `Enter a full path on ${host ? hostLabel(host) : "the host"}, for example ${example}.`;
	}

	const hostErrors = useMemo(
		() =>
			(hostRow?.errors ?? []).map((e) =>
				friendlyHostError(
					e,
					typedCwd,
					host ? hostLabel(host) : "the host",
					host?.trustedRoots ?? [],
					form.agentType === "claude_code" && form.launchMode === "headless"
						? "Use my Claude settings"
						: "Agent default",
				),
			),
		[hostRow, typedCwd, host, hostLabel, form.agentType, form.launchMode],
	);
	const shownWarnings = useMemo(
		() =>
			[...(hostRow?.warnings ?? []), ...(preview?.warnings ?? [])].filter(
				(w, i, all) => all.indexOf(w) === i && !QUICK_LAUNCH_SUPPRESSED_WARNINGS.includes(w),
			),
		[hostRow, preview],
	);
	const warnings = shownWarnings.filter((w) => !QUICK_LAUNCH_INFO_WARNINGS.includes(w));
	const notes = shownWarnings.filter((w) => QUICK_LAUNCH_INFO_WARNINGS.includes(w));

	const agentDefault = form.approvalPolicy === null || form.sandboxMode === null;
	const needsAgentDefaultAck =
		form.approvalPolicy === null || (form.agentType === "codex_cli" && form.sandboxMode === null);
	const ownersMatter = ui.showHostOwner || !userLoaded;
	const needsForeignAck = host !== null && ownersMatter && host.ownerUserId !== userId;
	const oldHost = (hostRow?.errors ?? []).some((e) => e.includes(OLD_HOST_MARKER));

	const reasons: string[] = [];
	if (!locked) {
		if (!form.hostId) reasons.push("Choose a host.");
		if (!form.cwd.trim()) reasons.push("Enter a directory.");
		else if (previewError) reasons.push(previewError);
		else if (cwdReason) reasons.push(cwdReason);
		else if (!previewSettled) reasons.push(checking ? "Checking…" : "Waiting for the check.");
		else if (hostRow && !hostRow.ok) {
			// A directory that isn't a full path on that host is a fix the person makes in the field above.
			const notFull = hostErrors.find((e) => e.startsWith(NOT_FULL_PATH));
			reasons.push(notFull ?? HOST_CANT_RUN_REASON);
		}
		if (needsAgentDefaultAck && !agentDefaultAck) {
			reasons.push("Tick the box about the agent's own settings.");
		}
		if (needsForeignAck && !foreignHostAck) reasons.push("Tick the box about the host's owner.");
	}
	const canStart =
		phase !== "submitting" && (locked ? pending !== null : reasons.length === 0 && previewSettled);

	const lines = useMemo(
		() => privilegeLabel(form.agentType, form.launchMode, form.approvalPolicy, form.sandboxMode),
		[form.agentType, form.launchMode, form.approvalPolicy, form.sandboxMode],
	);

	const suggestions = useMemo(
		() =>
			directorySuggestions(
				projects,
				host
					? { label: hostLabel(host), hostName: host.hostName, trustedRoots: host.trustedRoots }
					: null,
				sessions,
			),
		[projects, host, hostLabel, sessions],
	);

	const [recentRetrying, setRecentRetrying] = useState(false);
	const loadRecent = useCallback(async (isRetry: boolean) => {
		// The error and its Retry button stay on screen while a retry runs; the first load is not a retry.
		if (isRetry) setRecentRetrying(true);
		try {
			const res = await api.getLaunches();
			setRecent(res.launches.slice(0, RECENT_LAUNCHES_MAX));
			setRecentError(false);
		} catch {
			setRecentError(true);
		} finally {
			setRecentRetrying(false);
		}
	}, []);

	const recentAsked = useRef(false);
	useEffect(() => {
		if (!locked || recentAsked.current) return;
		recentAsked.current = true;
		void loadRecent(false);
	}, [locked, loadRecent]);

	const discardPending = useCallback(() => {
		clearAnyPending(storage, viewer);
		attempt.current = null;
		keyRef.current = null;
		recentAsked.current = false;
		setPending(null);
		setRecent(null);
		setPhase("idle");
		setSubmitError(null);
		resetAcks();
	}, [storage, viewer, resetAcks]);

	const dropAttempt = useCallback(() => {
		clearAnyPending(storage, viewer);
		attempt.current = null;
		keyRef.current = null;
		setPending(null);
	}, [storage, viewer]);

	const submit = useCallback(async (): Promise<LaunchRequest | null> => {
		if (submitting.current || !canStart) return null;
		let body: QuickLaunchBody;
		let id: string;
		let content: string;
		if (attempt.current) {
			({ body, id, content } = attempt.current);
		} else {
			if (!preview) return null;
			body = buildQuickLaunchBody(form, preview.launchSpec, "pending");
			content = fingerprintContent(body);
			if (keyRef.current?.content !== content) keyRef.current = { content, id: newQuickLaunchId() };
			id = keyRef.current.id;
			body = { ...body, metadata: { clientRequestId: id } };
		}
		submitting.current = true;
		setPhase("submitting");
		setSubmitError(null);
		const entry: PendingAttempt = { content, id, body, savedAt: now() };
		attempt.current = entry;
		try {
			const res = (await api.createLaunch(body)) as { launchRequest: LaunchRequest };
			const outcome = classifyCreateOutcome({ result: res });
			dropAttempt();
			if (outcome === "stored_rejected") {
				setSubmitError(res.launchRequest.error ?? "The server rejected this launch.");
				setPhase("idle");
				return null;
			}
			remembered = null;
			setCreated(res.launchRequest);
			setPhase("idle");
			return res.launchRequest;
		} catch (err) {
			const outcome = classifyCreateOutcome({ error: err });
			if (outcome === "nothing_stored") {
				dropAttempt();
				const status = (err as { status?: number }).status;
				setSubmitError(status === 409 ? CHANGED_REQUEST_MESSAGE : plainErrorMessage(err));
				if ((err as Error).message === HOST_NOT_CONNECTED) void loadHosts();
				setPhase("idle");
				return null;
			}
			const saved = storage !== null && writePending(storage, viewer, entry);
			if (!saved) unsaved.set(viewer, entry);
			setSavedDurably(saved);
			setFailedSends((n) => n + 1);
			// The page shows the request exactly as it was sent, so a retry in place can't look different from it.
			setForm(formFromBody(entry.body));
			setPending(entry);
			setPhase("maybe_stored");
			setSubmitError(saved ? MAYBE_STORED_MESSAGE : MAYBE_STORED_UNSAVED_MESSAGE);
			return null;
		} finally {
			submitting.current = false;
		}
	}, [canStart, preview, form, storage, viewer, now, dropAttempt, loadHosts]);

	return {
		hosts,
		retryHosts: loadHosts,
		hostsRetrying,
		liveHosts,
		supervisors,
		host,
		hostReason,
		projectsError,
		form,
		update,
		suggestions,
		preview,
		previewError,
		previewSettled,
		checking,
		hostRow,
		hostErrors,
		cwdReason,
		warnings,
		notes,
		lines,
		agentDefault,
		needsAgentDefaultAck,
		needsForeignAck,
		oldHost,
		agentDefaultAck,
		setAgentDefaultAck,
		foreignHostAck,
		setForeignHostAck,
		reasons,
		canStart,
		phase,
		submitting: phase === "submitting",
		locked,
		pending,
		submitError,
		submit,
		discardPending,
		recentLaunches: recent,
		recentLaunchesError: recentError,
		recentLaunchesRetrying: recentRetrying,
		pendingRequestId: pending?.id ?? null,
		retryRecentLaunches: () => loadRecent(true),
		created,
		emptyPromptHelp: EMPTY_PROMPT_HELP,
		failedSends,
		pendingNotice: savedDurably ? MAYBE_STORED_MESSAGE : MAYBE_STORED_UNSAVED_MESSAGE,
	};
}
