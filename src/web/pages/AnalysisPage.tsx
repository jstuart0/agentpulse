import { useCallback, useEffect, useRef, useState } from "react";
import type {
	AnalysisCandidateSession,
	AnalysisPreview,
	AnalysisRunListEntry,
	AnalysisRunResponse,
	AnalysisRunView,
} from "../../shared/analysis-report.js";
import { AGENT_METADATA } from "../../shared/constants.js";
import { AiGatedPage } from "../components/AiGatedPage.js";
import { LabsBadge } from "../components/LabsBadge.js";
import { PageShell } from "../components/PageShell.js";
import { ReportBody } from "../components/analysis/ReportBody.js";
import { type AnalysisTabId, AnalysisTabs, TAB_IDS } from "../components/analysis/analysis-tabs.js";
import { analysisApi } from "../lib/analysis-api.js";
import {
	PAGE,
	PURGE_REASON_LABEL,
	REFUSAL_LABEL,
	RUN_ERROR_LABEL,
	RUN_STATUS_LABEL,
	TOMBSTONE_LABEL,
	WORKLOG,
} from "../lib/analysis-copy.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { ApiError } from "../lib/api.js";
import { formatTimeAgo } from "../lib/utils.js";
import { WorklogTab } from "./WorklogTab.js";
import {
	MAX_PICK,
	POLL_MS,
	WINDOW_PRESETS,
	type WindowPreset,
	entryStatusText,
	entryTitle,
	previewNotes,
	progressLines,
	rangeFor,
	reportHeading,
	shouldPoll,
	startState,
	togglePick,
} from "./analysis-view-state.js";

function refusalText(err: unknown): string {
	if (err instanceof ApiError && err.code && err.code in REFUSAL_LABEL) {
		return REFUSAL_LABEL[err.code as keyof typeof REFUSAL_LABEL];
	}
	return plainErrorMessage(err);
}

function errorText(code: string | null): string | null {
	if (!code) return null;
	return code in RUN_ERROR_LABEL ? RUN_ERROR_LABEL[code as keyof typeof RUN_ERROR_LABEL] : null;
}

/** Cross-session analysis reports. Every string from the server is shown as React text, never markup. */
export function AnalysisPage() {
	const [reads, setReads] = useState(0);
	return (
		<AiGatedPage page="analysis" title={PAGE.title} onRetry={() => setReads((n) => n + 1)}>
			{({ interactive }) => <AnalysisView key={reads} interactive={interactive} />}
		</AiGatedPage>
	);
}

function AnalysisView({ interactive }: { interactive: boolean }) {
	const [tab, setTab] = useState<AnalysisTabId>("reports");
	const [candidates, setCandidates] = useState<AnalysisCandidateSession[] | null>(null);
	const [picked, setPicked] = useState<string[]>([]);
	const [pickNote, setPickNote] = useState<string | null>(null);
	const [preset, setPreset] = useState<WindowPreset>("24h");
	const [preview, setPreview] = useState<AnalysisPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [cancelError, setCancelError] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [runs, setRuns] = useState<AnalysisRunListEntry[] | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [detail, setDetail] = useState<AnalysisRunResponse | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const [focusDetail, setFocusDetail] = useState(false);
	const alive = useRef(true);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const lastStatus = useRef<string | null>(null);

	const loadRuns = useCallback(async () => {
		try {
			const res = await analysisApi.listAnalysisRuns();
			if (alive.current) {
				setRuns(res.runs);
				setLoadError(null);
			}
		} catch (err) {
			if (alive.current) setLoadError(refusalText(err));
		}
	}, []);

	const loadDetail = useCallback(async (id: string) => {
		try {
			const res = await analysisApi.getAnalysisRun(id);
			if (alive.current) setDetail(res);
		} catch (err) {
			if (alive.current) setLoadError(refusalText(err));
		}
	}, []);

	const loadCandidates = useCallback(() => {
		analysisApi
			.getAnalysisCandidates()
			.then((res) => alive.current && setCandidates(res.sessions))
			.catch((err) => alive.current && setLoadError(refusalText(err)));
	}, []);

	useEffect(() => {
		alive.current = true;
		loadCandidates();
		void loadRuns();
		return () => {
			alive.current = false;
		};
	}, [loadRuns, loadCandidates]);

	useEffect(() => {
		lastStatus.current = null;
		if (selected) void loadDetail(selected);
		else setDetail(null);
	}, [selected, loadDetail]);

	useEffect(() => {
		if (!focusDetail || !detail || detail.id !== selected) return;
		headingRef.current?.focus();
		headingRef.current?.scrollIntoView?.({ block: "start" });
		setFocusDetail(false);
	}, [focusDetail, detail, selected]);

	// What a screen reader hears when a report you started changes state.
	useEffect(() => {
		if (!detail || detail.kind !== "run" || detail.id !== selected) return;
		const before = lastStatus.current;
		lastStatus.current = detail.status;
		if (before === null || before === detail.status) return;
		if (detail.status === "succeeded") setAnnouncement(PAGE.reportReady);
		if (detail.status === "failed") setAnnouncement(PAGE.reportFailed);
	}, [detail, selected]);

	const polling = shouldPoll(runs ?? [], detail);
	useEffect(() => {
		if (!polling) return;
		const timer = setInterval(() => {
			void loadRuns();
			if (selected) void loadDetail(selected);
		}, POLL_MS);
		return () => clearInterval(timer);
	}, [polling, selected, loadRuns, loadDetail]);

	const range = preview ? { from: preview.from, to: preview.to } : null;
	const start = startState(picked, range, preview, busy);

	function retryLoads() {
		setLoadError(null);
		loadCandidates();
		void loadRuns();
		if (selected) void loadDetail(selected);
	}

	async function runPreview() {
		if (busy || picked.length === 0) return;
		setBusy(true);
		setError(null);
		try {
			const r = rangeFor(preset, new Date());
			setPreview(await analysisApi.previewAnalysis({ sessionIds: picked, ...r }));
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function startRun() {
		if (!preview || !start.ok) return;
		setBusy(true);
		setError(null);
		try {
			const made = await analysisApi.createAnalysisRun({
				sessionIds: picked,
				from: preview.from,
				to: preview.to,
			});
			setSelected(made.id);
			setFocusDetail(true);
			setAnnouncement(PAGE.started);
			await loadRuns();
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function cancel(id: string) {
		setCancelError(null);
		try {
			await analysisApi.cancelAnalysisRun(id);
			await loadRuns();
			await loadDetail(id);
		} catch (err) {
			setCancelError(refusalText(err));
		}
	}

	function choose(id: string) {
		setCancelError(null);
		setSelected(id);
		setFocusDetail(true);
	}

	return (
		<PageShell
			page="analysis"
			classic={{ outer: "p-4 md:p-6 space-y-4 max-w-5xl mx-auto" }}
			badge={<LabsBadge />}
			classicHeader={
				<header>
					<div className="flex items-center gap-2">
						<h1 className="text-xl font-semibold">{PAGE.title}</h1>
						<LabsBadge />
					</div>
				</header>
			}
		>
			<output aria-live="polite" className="sr-only">
				{announcement}
			</output>

			<AnalysisTabs
				label={PAGE.title}
				tabs={[
					{ id: "reports", label: WORKLOG.tabReports },
					{ id: "worklog", label: WORKLOG.tabWorklog },
				]}
				active={tab}
				onSelect={setTab}
			/>

			<div
				role="tabpanel"
				id={TAB_IDS.worklog.panel}
				aria-labelledby={TAB_IDS.worklog.tab}
				hidden={tab !== "worklog"}
			>
				{tab === "worklog" && <WorklogTab aiActive={interactive} />}
			</div>

			<div
				role="tabpanel"
				id={TAB_IDS.reports.panel}
				aria-labelledby={TAB_IDS.reports.tab}
				hidden={tab !== "reports"}
				className="space-y-4"
			>
				{tab === "reports" && (
					<>
						<p className="text-xs text-muted-foreground">{PAGE.intro}</p>

						{loadError && (
							<div
								role="alert"
								className="flex flex-wrap items-center gap-2 rounded border border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300 p-3 text-xs"
							>
								<span>{loadError}</span>
								<button
									type="button"
									onClick={retryLoads}
									className="px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-background hover:bg-muted text-foreground"
								>
									{PAGE.retry}
								</button>
							</div>
						)}
						{error && (
							<div
								role="alert"
								className="rounded border border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300 p-3 text-xs"
							>
								{error}
							</div>
						)}

						{interactive && (
							<section
								className="rounded border border-border bg-card p-3 space-y-3"
								aria-labelledby="an-pick"
							>
								<h2 id="an-pick" className="text-sm font-medium">
									{PAGE.pickHeading}
								</h2>
								{candidates === null ? (
									<p className="text-xs text-muted-foreground">{PAGE.loading}</p>
								) : candidates.length === 0 ? (
									<p className="text-xs text-muted-foreground">{PAGE.noCandidates}</p>
								) : (
									<ul className="space-y-1">
										{candidates.map((c) => (
											<li key={c.sessionId}>
												<label className="flex items-center gap-2 text-xs min-h-[44px] md:min-h-[32px]">
													<input
														type="checkbox"
														className="h-4 w-4"
														checked={picked.includes(c.sessionId)}
														onChange={() => {
															const next = togglePick(picked, c.sessionId);
															setPicked(next.ids);
															setPreview(null);
															setPickNote(next.refused ? REFUSAL_LABEL.too_many_sessions : null);
														}}
													/>
													<span className="font-medium">{c.label}</span>
													<span className="text-muted-foreground">
														{PAGE.candidateLine(
															AGENT_METADATA[c.agentType as keyof typeof AGENT_METADATA]?.label ??
																c.agentType,
															c.machine,
															c.lastActivityAt ? formatTimeAgo(c.lastActivityAt) : null,
														)}
													</span>
												</label>
											</li>
										))}
									</ul>
								)}
								<p className="text-[11px] text-muted-foreground" aria-live="polite">
									{pickNote ?? `${picked.length} of ${MAX_PICK} chosen`}
								</p>

								<div className="flex flex-wrap items-center gap-2">
									<label className="text-xs" htmlFor="an-window">
										{PAGE.windowHeading}
									</label>
									<select
										id="an-window"
										value={preset}
										onChange={(e) => {
											setPreset(e.target.value as WindowPreset);
											setPreview(null);
										}}
										className="text-xs rounded border border-border bg-background px-2 py-1 min-h-[44px] md:min-h-0"
									>
										{WINDOW_PRESETS.map((p) => (
											<option key={p.id} value={p.id}>
												{p.label}
											</option>
										))}
									</select>
									<button
										type="button"
										onClick={() => void runPreview()}
										aria-disabled={busy || picked.length === 0}
										className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-background hover:bg-muted aria-disabled:opacity-50"
									>
										{PAGE.previewButton}
									</button>
									<button
										type="button"
										onClick={() => void startRun()}
										aria-disabled={!start.ok}
										aria-describedby={start.reason ? "an-start-reason" : undefined}
										className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-primary text-primary-foreground aria-disabled:opacity-50"
									>
										{PAGE.startButton}
									</button>
								</div>
								{start.reason && (
									<p id="an-start-reason" className="text-[11px] text-muted-foreground">
										{start.reason}
									</p>
								)}
								<p className="text-[11px] text-muted-foreground">{PAGE.readsNote}</p>

								{preview && (
									<ul className="space-y-1 text-xs">
										{preview.sessions.map((s) => (
											<li key={s.sessionId} className="rounded border border-border/70 p-2">
												<span className="font-medium">{s.label}</span>
												<span className="text-muted-foreground">
													{" "}
													· {s.eventsInRange} {s.eventsInRange === 1 ? "event" : "events"} in range
												</span>
												{previewNotes(s).map((n) => (
													<p key={n} className="text-[11px] text-muted-foreground">
														{n}
													</p>
												))}
											</li>
										))}
									</ul>
								)}
							</section>
						)}

						<section className="space-y-2" aria-labelledby="an-runs">
							<h2 id="an-runs" className="text-sm font-medium">
								{PAGE.runsHeading}
							</h2>
							{runs === null ? (
								<p className="text-xs text-muted-foreground">{PAGE.loadingRuns}</p>
							) : runs.length === 0 ? (
								<p className="text-xs text-muted-foreground">{PAGE.noRuns}</p>
							) : (
								<ul className="space-y-1">
									{runs.map((r) => (
										<li key={r.id}>
											<button
												type="button"
												onClick={() => choose(r.id)}
												aria-current={selected === r.id ? "true" : undefined}
												className={`w-full text-left rounded border px-3 py-2 text-xs hover:bg-muted min-h-[44px] ${
													selected === r.id ? "border-primary bg-muted" : "border-border bg-card"
												}`}
											>
												<span className="font-medium">{entryTitle(r)}</span>
												<span className="text-muted-foreground">
													{" "}
													· {entryStatusText(r)} · {formatTimeAgo(r.createdAt)}
												</span>
												{selected === r.id && (
													<span className="sr-only"> ({PAGE.selectedRun})</span>
												)}
											</button>
										</li>
									))}
								</ul>
							)}
							<p className="text-[11px] text-muted-foreground">{PAGE.adminNote}</p>
						</section>

						{detail && (
							<RunDetail
								run={detail}
								headingRef={headingRef}
								cancelError={cancelError}
								onCancel={() => void cancel(detail.id)}
							/>
						)}
					</>
				)}
			</div>
		</PageShell>
	);
}

type HeadingRef = React.RefObject<HTMLHeadingElement | null>;

function RunDetail({
	run,
	headingRef,
	onCancel,
	cancelError,
}: {
	run: AnalysisRunResponse;
	headingRef: HeadingRef;
	onCancel: () => void;
	cancelError: string | null;
}) {
	if (run.kind === "tombstone") {
		return (
			<section
				className="rounded border border-border bg-card p-3 text-xs space-y-1"
				aria-labelledby="an-detail-heading"
			>
				<h2
					id="an-detail-heading"
					ref={headingRef}
					tabIndex={-1}
					className="text-sm font-medium outline-none"
				>
					{run.state === "purged" ? PAGE.removedLabel : PAGE.hiddenLabel}
				</h2>
				<p>{TOMBSTONE_LABEL[run.state]}</p>
				{run.purgedReason && (
					<p className="text-muted-foreground">{PURGE_REASON_LABEL[run.purgedReason]}</p>
				)}
			</section>
		);
	}
	return (
		<ViewDetail run={run} headingRef={headingRef} onCancel={onCancel} cancelError={cancelError} />
	);
}

function ViewDetail({
	run,
	headingRef,
	onCancel,
	cancelError,
}: {
	run: AnalysisRunView;
	headingRef: HeadingRef;
	onCancel: () => void;
	cancelError: string | null;
}) {
	const reason = errorText(run.errorCode);
	return (
		<section
			className="rounded border border-border bg-card p-3 space-y-3"
			aria-labelledby="an-detail-heading"
		>
			<h2
				id="an-detail-heading"
				ref={headingRef}
				tabIndex={-1}
				className="text-sm font-medium outline-none"
			>
				{reportHeading(run.scope.length, run.timeFrom, run.timeTo)}
			</h2>
			<div className="flex items-center justify-between gap-2">
				<p className="text-xs font-medium">{RUN_STATUS_LABEL[run.status]}</p>
				{run.status === "queued" && run.mine && (
					<button
						type="button"
						onClick={onCancel}
						aria-describedby={cancelError ? "an-cancel-error" : undefined}
						className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted"
					>
						{PAGE.cancelButton}
					</button>
				)}
			</div>
			{progressLines(run).map((line) => (
				<p key={line} className="text-[11px] text-muted-foreground">
					{line}
				</p>
			))}
			{cancelError && (
				<p id="an-cancel-error" role="alert" className="text-xs text-red-800 dark:text-red-300">
					{cancelError}
				</p>
			)}
			{reason && <p className="text-xs text-red-800 dark:text-red-300">{reason}</p>}
			<ReportBody report={run.report} coverage={run.coverage} />
		</section>
	);
}
