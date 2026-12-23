import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	EMPTY_PROMPT_HELP,
	type PendingAttempt,
	type PendingStorage,
	QUICK_LAUNCH_PRIVILEGE_DEFAULTS,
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
	newQuickLaunchId,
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

export type HostsLoad =
	| { phase: "loading" }
	| { phase: "error"; message: string }
	| { phase: "ready"; supervisors: SupervisorRecord[] };

interface Remembered {
	form: QuickLaunchForm;
}

/** D15: the form lives in module memory for the page's life. Cleared after a stored launch and on sign-out. */
let remembered: Remembered | null = null;

export function forgetQuickLaunchMemory(): void {
	remembered = null;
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
	const [form, setForm] = useState<QuickLaunchForm>(
		() => remembered?.form ?? defaultQuickLaunchForm(),
	);
	const [hostReason, setHostReason] = useState<string | null>(null);
	const [preview, setPreview] = useState<TemplatePreview | null>(null);
	const [previewError, setPreviewError] = useState("");
	const [previewPending, setPreviewPending] = useState(false);
	const [checking, setChecking] = useState(false);
	const [agentDefaultAck, setAgentDefaultAck] = useState(false);
	const [foreignHostAck, setForeignHostAck] = useState(false);
	const [phase, setPhase] = useState<Phase>("idle");
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [created, setCreated] = useState<LaunchRequest | null>(null);
	const [recent, setRecent] = useState<LaunchRequest[] | null>(null);
	const [recentError, setRecentError] = useState(false);

	const attempt = useRef<PendingAttempt | null>(null);
	const keyRef = useRef<{ content: string; id: string } | null>(null);
	const submitting = useRef(false);
	const previewOrder = useRef(createRequestOrder());
	const sessions = useSessionStore((s) => s.sessions);

	// A pending attempt from before a reload comes back locked.
	const [pending, setPending] = useState<PendingAttempt | null>(() => {
		if (!storage) return null;
		const found = readPending(storage, viewer, now());
		attempt.current = found;
		return found;
	});
	const locked = pending !== null;
	useEffect(() => {
		if (pending && phase === "idle") setPhase("restored");
	}, [pending, phase]);

	const loadHosts = useCallback(async () => {
		setHosts({ phase: "loading" });
		try {
			const res = await api.getSupervisors();
			setHosts({ phase: "ready", supervisors: res.supervisors });
		} catch (err) {
			setHosts({ phase: "error", message: plainErrorMessage(err) });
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
		if (pending) {
			setForm((f) => ({ ...f, hostId: pending.body.requestedSupervisorId ?? "" }));
			return;
		}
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
	const liveHosts = supervisors.filter((s) => s.status === "connected");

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

	const hostRow = useMemo(
		() => preview?.hostCompatibility.find((row) => row.supervisorId === form.hostId) ?? null,
		[preview, form.hostId],
	);
	const previewSettled = !previewPending && preview !== null && previewMatchesForm(preview, form);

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
		else if (!previewSettled) reasons.push(checking ? "Checking…" : "Waiting for the check.");
		else if (hostRow && !hostRow.ok) reasons.push(...hostRow.errors);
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

	const loadRecent = useCallback(async () => {
		setRecentError(false);
		try {
			const res = await api.getLaunches();
			setRecent(res.launches.slice(0, RECENT_LAUNCHES_MAX));
		} catch {
			setRecentError(true);
		}
	}, []);

	const recentAsked = useRef(false);
	useEffect(() => {
		if (!locked || recentAsked.current) return;
		recentAsked.current = true;
		void loadRecent();
	}, [locked, loadRecent]);

	const discardPending = useCallback(() => {
		if (storage) clearPending(storage, viewer);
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
		if (storage) clearPending(storage, viewer);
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
			if (storage) writePending(storage, viewer, entry);
			setPending(entry);
			setPhase("maybe_stored");
			setSubmitError(MAYBE_STORED_MESSAGE);
			return null;
		} finally {
			submitting.current = false;
		}
	}, [canStart, preview, form, storage, viewer, now, dropAttempt, loadHosts]);

	return {
		hosts,
		retryHosts: loadHosts,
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
		hostWarnings: hostRow?.warnings ?? [],
		previewWarnings: preview?.warnings ?? [],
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
		retryRecentLaunches: loadRecent,
		created,
		emptyPromptHelp: EMPTY_PROMPT_HELP,
		pendingNotice: MAYBE_STORED_MESSAGE,
	};
}
