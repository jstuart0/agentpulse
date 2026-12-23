import { useCallback, useEffect, useRef, useState } from "react";
import type {
	AnalysisCandidateSession,
	AnalysisItem,
	AnalysisPreview,
	AnalysisRunListEntry,
	AnalysisRunResponse,
	AnalysisRunView,
} from "../../shared/analysis-report.js";
import { LabsBadge } from "../components/LabsBadge.js";
import {
	EXCLUSION_LABEL,
	PAGE,
	PURGE_REASON_LABEL,
	REFUSAL_LABEL,
	RUN_ERROR_LABEL,
	RUN_STATUS_LABEL,
	TOMBSTONE_LABEL,
	VALIDATION_OUTCOME_LABEL,
	VERIFICATION_LABEL,
	WORKLOG,
} from "../lib/analysis-copy.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { ApiError, api } from "../lib/api.js";
import { formatTimeAgo } from "../lib/utils.js";
import { WorklogTab } from "./WorklogTab.js";
import {
	MAX_PICK,
	POLL_MS,
	WINDOW_PRESETS,
	type WindowPreset,
	entryTitle,
	previewNotes,
	rangeFor,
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
	const [tab, setTab] = useState<"reports" | "worklog">("reports");
	const [candidates, setCandidates] = useState<AnalysisCandidateSession[] | null>(null);
	const [picked, setPicked] = useState<string[]>([]);
	const [pickNote, setPickNote] = useState<string | null>(null);
	const [preset, setPreset] = useState<WindowPreset>("24h");
	const [preview, setPreview] = useState<AnalysisPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [runs, setRuns] = useState<AnalysisRunListEntry[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [detail, setDetail] = useState<AnalysisRunResponse | null>(null);
	const alive = useRef(true);

	const loadRuns = useCallback(async () => {
		try {
			const res = await api.listAnalysisRuns();
			if (alive.current) setRuns(res.runs);
		} catch (err) {
			if (alive.current) setError(refusalText(err));
		}
	}, []);

	const loadDetail = useCallback(async (id: string) => {
		try {
			const res = await api.getAnalysisRun(id);
			if (alive.current) setDetail(res);
		} catch (err) {
			if (alive.current) setError(refusalText(err));
		}
	}, []);

	useEffect(() => {
		alive.current = true;
		api
			.getAnalysisCandidates()
			.then((res) => alive.current && setCandidates(res.sessions))
			.catch((err) => alive.current && setError(refusalText(err)));
		void loadRuns();
		return () => {
			alive.current = false;
		};
	}, [loadRuns]);

	useEffect(() => {
		if (selected) void loadDetail(selected);
		else setDetail(null);
	}, [selected, loadDetail]);

	const polling = shouldPoll(runs, detail);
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

	async function runPreview() {
		setBusy(true);
		setError(null);
		try {
			const r = rangeFor(preset, new Date());
			setPreview(await api.previewAnalysis({ sessionIds: picked, ...r }));
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function startRun() {
		if (!preview) return;
		setBusy(true);
		setError(null);
		try {
			const made = await api.createAnalysisRun({
				sessionIds: picked,
				from: preview.from,
				to: preview.to,
			});
			setSelected(made.id);
			await loadRuns();
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function cancel(id: string) {
		try {
			await api.cancelAnalysisRun(id);
			await loadRuns();
			await loadDetail(id);
		} catch (err) {
			setError(refusalText(err));
		}
	}

	return (
		<div className="p-4 md:p-6 space-y-4 max-w-5xl mx-auto">
			<header>
				<div className="flex items-center gap-2">
					<h1 className="text-xl font-semibold">{PAGE.title}</h1>
					<LabsBadge />
				</div>
				<p className="text-xs text-muted-foreground">{PAGE.intro}</p>
			</header>

			<div role="tablist" aria-label={PAGE.title} className="flex gap-2">
				{(["reports", "worklog"] as const).map((id) => (
					<button
						key={id}
						type="button"
						role="tab"
						aria-selected={tab === id}
						onClick={() => setTab(id)}
						className={`text-xs px-3 py-2 rounded border border-border min-h-[44px] ${
							tab === id ? "bg-muted font-medium" : "bg-background hover:bg-muted"
						}`}
					>
						{id === "reports" ? WORKLOG.tabReports : WORKLOG.tabWorklog}
					</button>
				))}
			</div>

			{tab === "worklog" && <WorklogTab />}

			{tab === "reports" && error && (
				<div
					role="alert"
					className="rounded border border-red-500/30 bg-red-500/10 text-red-300 p-3 text-xs"
				>
					{error}
				</div>
			)}

			{tab === "reports" && (
				<section
					className="rounded border border-border bg-card p-3 space-y-3"
					aria-labelledby="an-pick"
				>
					<h2 id="an-pick" className="text-sm font-medium">
						{PAGE.pickHeading}
					</h2>
					{candidates === null ? (
						<p className="text-xs text-muted-foreground">Loading…</p>
					) : candidates.length === 0 ? (
						<p className="text-xs text-muted-foreground">{PAGE.noCandidates}</p>
					) : (
						<ul className="space-y-1">
							{candidates.map((c) => (
								<li key={c.sessionId}>
									<label className="flex items-center gap-2 text-xs min-h-[32px]">
										<input
											type="checkbox"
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
											{c.agentType}
											{c.machine ? ` · ${c.machine}` : ""}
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
							className="text-xs rounded border border-border bg-background px-2 py-1"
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
							disabled={busy || picked.length === 0}
							className="text-xs px-3 py-1 rounded border border-border bg-background hover:bg-muted disabled:opacity-50"
						>
							{PAGE.previewButton}
						</button>
						<button
							type="button"
							onClick={() => void startRun()}
							disabled={!start.ok}
							className="text-xs px-3 py-1 rounded border border-border bg-primary text-primary-foreground disabled:opacity-50"
						>
							{PAGE.startButton}
						</button>
					</div>
					{start.reason && <p className="text-[11px] text-muted-foreground">{start.reason}</p>}
					<p className="text-[11px] text-muted-foreground">{PAGE.readsNote}</p>

					{preview && (
						<ul className="space-y-1 text-xs">
							{preview.sessions.map((s) => (
								<li key={s.sessionId} className="rounded border border-border/70 p-2">
									<span className="font-medium">{s.label}</span>
									<span className="text-muted-foreground">
										{" "}
										· {s.eventsInRange} events in range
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

			{tab === "reports" && (
				<section className="space-y-2" aria-labelledby="an-runs">
					<h2 id="an-runs" className="text-sm font-medium">
						{PAGE.runsHeading}
					</h2>
					{runs.length === 0 ? (
						<p className="text-xs text-muted-foreground">{PAGE.noRuns}</p>
					) : (
						<ul className="space-y-1">
							{runs.map((r) => (
								<li key={r.id}>
									<button
										type="button"
										onClick={() => setSelected(r.id)}
										aria-current={selected === r.id}
										className="w-full text-left rounded border border-border bg-card px-3 py-2 text-xs hover:bg-muted min-h-[44px]"
									>
										<span className="font-medium">{entryTitle(r)}</span>
										<span className="text-muted-foreground">
											{" "}
											· {RUN_STATUS_LABEL[r.status]} · {formatTimeAgo(r.createdAt)}
										</span>
									</button>
								</li>
							))}
						</ul>
					)}
					<p className="text-[11px] text-muted-foreground">{PAGE.adminNote}</p>
				</section>
			)}

			{tab === "reports" && detail && (
				<RunDetail run={detail} onCancel={() => void cancel(detail.id)} />
			)}
		</div>
	);
}

function Items({ heading, items }: { heading: string; items: AnalysisItem[] }) {
	if (items.length === 0) return null;
	return (
		<section className="space-y-1">
			<h3 className="text-sm font-medium">{heading}</h3>
			<ul className="space-y-2">
				{items.map((item, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
					<li key={i} className="text-xs">
						<p>{item.summary}</p>
						{item.detail && <p className="text-muted-foreground">{item.detail}</p>}
					</li>
				))}
			</ul>
		</section>
	);
}

function RunDetail({ run, onCancel }: { run: AnalysisRunResponse; onCancel: () => void }) {
	if (run.kind === "tombstone") {
		return (
			<section className="rounded border border-border bg-card p-3 text-xs" aria-label="Report">
				<p>{TOMBSTONE_LABEL[run.state]}</p>
				{run.purgedReason && (
					<p className="text-muted-foreground">{PURGE_REASON_LABEL[run.purgedReason]}</p>
				)}
			</section>
		);
	}
	return <ViewDetail run={run} onCancel={onCancel} />;
}

function ViewDetail({ run, onCancel }: { run: AnalysisRunView; onCancel: () => void }) {
	const report = run.report;
	const reason = errorText(run.errorCode);
	return (
		<section className="rounded border border-border bg-card p-3 space-y-3" aria-label="Report">
			<div className="flex items-center justify-between gap-2">
				<p className="text-xs font-medium">{RUN_STATUS_LABEL[run.status]}</p>
				{run.status === "queued" && run.mine && (
					<button
						type="button"
						onClick={onCancel}
						className="text-xs px-3 py-1 rounded border border-border hover:bg-muted"
					>
						{PAGE.cancelButton}
					</button>
				)}
			</div>
			{reason && <p className="text-xs text-red-300">{reason}</p>}
			{report && (
				<>
					<section>
						<h3 className="text-sm font-medium">{PAGE.overviewHeading}</h3>
						<p className="text-xs whitespace-pre-wrap">{report.overview}</p>
					</section>
					<section className="space-y-1">
						<h3 className="text-sm font-medium">{PAGE.accomplishmentsHeading}</h3>
						<ul className="space-y-2">
							{report.accomplishments.map((a, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
								<li key={i} className="text-xs">
									<p>{a.summary}</p>
									<p className="text-[11px] text-muted-foreground">
										{VERIFICATION_LABEL[a.verification]}
									</p>
								</li>
							))}
						</ul>
					</section>
					<section className="space-y-1">
						<h3 className="text-sm font-medium">{PAGE.validationsHeading}</h3>
						<ul className="space-y-2">
							{report.validations.map((v, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
								<li key={i} className="text-xs">
									<p>{v.summary}</p>
									<p className="text-[11px] text-muted-foreground">
										{VALIDATION_OUTCOME_LABEL[v.outcome]}
									</p>
								</li>
							))}
						</ul>
					</section>
					<Items heading={PAGE.unfinishedHeading} items={report.unfinished} />
					<Items heading={PAGE.decisionsHeading} items={report.decisions} />
				</>
			)}
			{run.coverage && (
				<section className="space-y-1">
					<h3 className="text-sm font-medium">{PAGE.coverageHeading}</h3>
					<ul className="space-y-1 text-xs">
						{run.coverage.sessions.map((s) => (
							<li key={s.sessionId}>
								<span className="font-medium">{s.label}</span>
								<span className="text-muted-foreground">
									{" "}
									·{" "}
									{s.included
										? `${s.keyEventsUsed} events, ${s.actionsUsed} actions`
										: s.exclusion
											? EXCLUSION_LABEL[s.exclusion]
											: ""}
								</span>
							</li>
						))}
					</ul>
				</section>
			)}
		</section>
	);
}
