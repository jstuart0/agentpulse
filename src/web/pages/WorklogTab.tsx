import { useCallback, useEffect, useRef, useState } from "react";
import {
	WORKLOG_MANUAL_LIMIT,
	type WorklogDayEntry,
	type WorklogDayView,
	type WorklogRefusalCode,
	type WorklogSettings,
} from "../../shared/analysis-worklog.js";
import { ReportBody } from "../components/analysis/ReportBody.js";
import { analysisApi } from "../lib/analysis-api.js";
import {
	WORKLOG,
	WORKLOG_DAY_BODY,
	WORKLOG_DAY_STATE_LABEL,
	WORKLOG_REFUSAL_LABEL,
} from "../lib/analysis-copy.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { ApiError } from "../lib/api.js";
import {
	WORKLOG_POLL_MS,
	browserZone,
	coverageNote,
	daysWithYesterday,
	generateState,
	isKnownZone,
	lastAttemptNote,
	shouldPollWorklog,
	worklogFileName,
	zoneDraft,
	zoneWillChange,
} from "./worklog-view-state.js";

function refusalText(err: unknown): string {
	if (err instanceof ApiError && err.code && err.code in WORKLOG_REFUSAL_LABEL) {
		return WORKLOG_REFUSAL_LABEL[err.code as WorklogRefusalCode];
	}
	return plainErrorMessage(err);
}

function zoneChoices(): string[] {
	const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
	try {
		return intl.supportedValuesOf?.("timeZone") ?? [];
	} catch {
		return [];
	}
}

/** The daily work log. Every string from the server, the log text included, is shown as React text, never markup. */
export function WorklogTab() {
	const [settings, setSettings] = useState<WorklogSettings | null>(null);
	const [enabled, setEnabled] = useState(false);
	const [zone, setZone] = useState("UTC");
	const [days, setDays] = useState<WorklogDayEntry[] | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [view, setView] = useState<WorklogDayView | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [zoneError, setZoneError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const [focusDay, setFocusDay] = useState(false);
	const alive = useRef(true);
	const dayHeading = useRef<HTMLHeadingElement>(null);
	const lastStatus = useRef<string | null>(null);

	const loadDays = useCallback(async () => {
		try {
			const res = await analysisApi.getWorklogDays();
			if (alive.current) {
				setDays(res.days);
				setLoadError(null);
			}
		} catch (err) {
			if (alive.current) setLoadError(refusalText(err));
		}
	}, []);

	const loadDay = useCallback(async (date: string) => {
		try {
			const res = await analysisApi.getWorklogDay(date);
			if (alive.current) setView(res);
		} catch (err) {
			if (alive.current) setLoadError(refusalText(err));
		}
	}, []);

	const loadSettings = useCallback(() => {
		analysisApi
			.getWorklogSettings()
			.then((s) => {
				if (!alive.current) return;
				setSettings(s);
				setEnabled(s.enabled);
				setZone(zoneDraft(s, browserZone()));
			})
			.catch((err) => alive.current && setLoadError(refusalText(err)));
	}, []);

	useEffect(() => {
		alive.current = true;
		loadSettings();
		void loadDays();
		return () => {
			alive.current = false;
		};
	}, [loadDays, loadSettings]);

	useEffect(() => {
		lastStatus.current = null;
		if (selected) void loadDay(selected);
		else setView(null);
	}, [selected, loadDay]);

	useEffect(() => {
		if (!focusDay || !view || view.date !== selected) return;
		dayHeading.current?.focus();
		dayHeading.current?.scrollIntoView?.({ block: "start" });
		setFocusDay(false);
	}, [focusDay, view, selected]);

	// What a screen reader hears when the log being written finishes.
	useEffect(() => {
		if (!view || view.date !== selected) return;
		const now = view.latest?.status ?? null;
		const before = lastStatus.current;
		lastStatus.current = now;
		if (before === null || before === now) return;
		if (now === "succeeded") setAnnouncement(WORKLOG.logReady);
		if (now === "failed") setAnnouncement(WORKLOG.logFailed);
	}, [view, selected]);

	const polling = shouldPollWorklog(days ?? [], view);
	useEffect(() => {
		if (!polling) return;
		const timer = setInterval(() => {
			void loadDays();
			if (selected) void loadDay(selected);
		}, WORKLOG_POLL_MS);
		return () => clearInterval(timer);
	}, [polling, selected, loadDays, loadDay]);

	function retryLoads() {
		setLoadError(null);
		loadSettings();
		void loadDays();
		if (selected) void loadDay(selected);
	}

	async function save() {
		if (busy) return;
		if (!isKnownZone(zone)) {
			setZoneError(WORKLOG.invalidZone);
			return;
		}
		setBusy(true);
		setError(null);
		setZoneError(null);
		setNote(null);
		try {
			const saved = await analysisApi.saveWorklogSettings({ enabled, timezone: zone.trim() });
			setSettings(saved);
			setZone(zoneDraft(saved, browserZone()));
			setNote(WORKLOG.saved);
		} catch (err) {
			if (err instanceof ApiError && err.code === "invalid_timezone") {
				setZoneError(WORKLOG.invalidZone);
			} else {
				setError(refusalText(err));
			}
		} finally {
			setBusy(false);
		}
	}

	async function generate(date: string) {
		if (busy || !generation?.ok) return;
		setBusy(true);
		setError(null);
		try {
			await analysisApi.generateWorklogDay(date);
			setAnnouncement(WORKLOG.generateStarted);
			setFocusDay(true);
			await loadDays();
			await loadDay(date);
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function copy(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			setNote(WORKLOG.copied);
		} catch {
			setNote(null);
		}
	}

	function download(date: string, text: string) {
		const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = worklogFileName(date);
		link.click();
		URL.revokeObjectURL(url);
	}

	const zones = zoneChoices();
	const now = new Date();
	const listed = days === null ? null : daysWithYesterday(days, settings, now);
	const generation = selected ? generateState(selected, settings, view, now, busy) : null;
	const coverage = view ? coverageNote(view) : null;
	const attemptNote = view ? lastAttemptNote(view) : null;
	const report = view?.run?.kind === "run" ? view.run : null;

	return (
		<div className="space-y-4">
			<p className="text-xs text-muted-foreground">{WORKLOG.intro}</p>
			<p className="text-[11px] text-muted-foreground">{WORKLOG.spendLine(WORKLOG_MANUAL_LIMIT)}</p>

			<output aria-live="polite" className="sr-only">
				{announcement}
			</output>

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
						{WORKLOG.retry}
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

			<section
				className="rounded border border-border bg-card p-3 space-y-2"
				aria-labelledby="wl-settings"
			>
				<h2 id="wl-settings" className="text-sm font-medium">
					{WORKLOG.settingsHeading}
				</h2>
				<label className="flex items-center gap-2 text-xs min-h-[44px] md:min-h-[32px]">
					<input
						type="checkbox"
						className="h-4 w-4"
						checked={enabled}
						onChange={(e) => setEnabled(e.target.checked)}
					/>
					{WORKLOG.enableLabel}
				</label>
				<div className="flex flex-wrap items-center gap-2">
					<label className="text-xs" htmlFor="wl-zone">
						{WORKLOG.zoneLabel}
					</label>
					<input
						id="wl-zone"
						list="wl-zones"
						value={zone}
						onChange={(e) => {
							setZone(e.target.value);
							setZoneError(null);
						}}
						aria-invalid={zoneError ? true : undefined}
						aria-describedby={zoneError ? "wl-zone-error wl-zone-help" : "wl-zone-help"}
						className="text-xs rounded border border-border bg-background px-2 py-1 min-h-[44px] md:min-h-0 min-w-[12rem]"
					/>
					<datalist id="wl-zones">
						{zones.map((z) => (
							<option key={z} value={z} />
						))}
					</datalist>
					<button
						type="button"
						onClick={() => void save()}
						aria-disabled={busy}
						className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-primary text-primary-foreground aria-disabled:opacity-50"
					>
						{WORKLOG.saveButton}
					</button>
				</div>
				{zoneError && (
					<p id="wl-zone-error" className="text-[11px] text-red-800 dark:text-red-300">
						{zoneError}
					</p>
				)}
				<p id="wl-zone-help" className="text-[11px] text-muted-foreground">
					{WORKLOG.zoneHelp}
				</p>
				{zoneWillChange(settings, zone) && (
					<p className="text-[11px] text-amber-800 dark:text-amber-300">
						{WORKLOG.zoneChangeWarning}
					</p>
				)}
				{settings?.pending && (
					<p className="text-[11px] text-muted-foreground">
						{WORKLOG.pendingZone(settings.pending.effectiveFrom, settings.pending.timezone)}
					</p>
				)}
				{settings?.enabled && settings.enabledOn && (
					<p className="text-[11px] text-muted-foreground">
						{WORKLOG.startsOn(settings.enabledOn)}
					</p>
				)}
				<p className="text-[11px] text-muted-foreground" aria-live="polite">
					{note}
				</p>
			</section>

			<section className="space-y-2" aria-labelledby="wl-days">
				<h2 id="wl-days" className="text-sm font-medium">
					{WORKLOG.daysHeading}
				</h2>
				{listed === null ? (
					<p className="text-xs text-muted-foreground">{WORKLOG.loadingDays}</p>
				) : listed.length === 0 ? (
					<p className="text-xs text-muted-foreground">{WORKLOG.noDays}</p>
				) : (
					<ul className="space-y-1">
						{listed.map((d) => (
							<li key={d.date}>
								<button
									type="button"
									onClick={() => {
										setSelected(d.date);
										setFocusDay(true);
									}}
									aria-current={selected === d.date ? "true" : undefined}
									className={`w-full text-left rounded border px-3 py-2 text-xs hover:bg-muted min-h-[44px] ${
										selected === d.date ? "border-primary bg-muted" : "border-border bg-card"
									}`}
								>
									<span className="font-medium">{d.date}</span>
									<span className="text-muted-foreground">
										{" "}
										· {WORKLOG_DAY_STATE_LABEL[d.state]}
									</span>
								</button>
							</li>
						))}
					</ul>
				)}
			</section>

			{selected && (
				<section
					className="rounded border border-border bg-card p-3 space-y-3"
					aria-labelledby="wl-day-heading"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2
							id="wl-day-heading"
							ref={dayHeading}
							tabIndex={-1}
							className="text-sm font-medium outline-none"
						>
							{WORKLOG.dayHeading(selected)}
						</h2>
						{generation &&
							(generation.ok || generation.reason !== null || generation.generating) && (
								<button
									type="button"
									onClick={() => void generate(selected)}
									aria-disabled={!generation.ok}
									aria-describedby={generation.reason ? "wl-generate-reason" : undefined}
									className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted aria-disabled:opacity-50"
								>
									{generation.generating
										? WORKLOG.generating
										: view?.state === "none"
											? WORKLOG.generateFirst
											: WORKLOG.generateButton}
								</button>
							)}
					</div>
					{generation?.reason && (
						<p id="wl-generate-reason" className="text-[11px] text-muted-foreground">
							{generation.reason}
						</p>
					)}
					{view && (
						<p className="text-xs">
							{view.state === "log" ? WORKLOG_DAY_STATE_LABEL.log : WORKLOG_DAY_BODY[view.state]}
						</p>
					)}
					{attemptNote && <p className="text-xs text-red-800 dark:text-red-300">{attemptNote}</p>}
					{view?.timezone && (
						<p className="text-[11px] text-muted-foreground">{WORKLOG.dayZone(view.timezone)}</p>
					)}
					{view?.markdown && (
						<div className="flex gap-2">
							<button
								type="button"
								onClick={() => void copy(view.markdown ?? "")}
								className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted"
							>
								{WORKLOG.copyButton}
							</button>
							<button
								type="button"
								onClick={() => download(view.date, view.markdown ?? "")}
								className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted"
							>
								{WORKLOG.downloadButton}
							</button>
						</div>
					)}
					{report?.report ? (
						<ReportBody report={report.report} coverage={report.coverage} />
					) : (
						view?.markdown && (
							<pre className="text-xs whitespace-pre-wrap break-words font-sans">
								{view.markdown}
							</pre>
						)
					)}
					{coverage && (
						<section className="space-y-1">
							<h3 className="text-sm font-medium">{coverage.heading}</h3>
							{coverage.sessions.length > 0 && (
								<>
									<p className="text-[11px] text-muted-foreground">{coverage.intro}</p>
									<ul className="text-xs space-y-1">
										{coverage.sessions.map((s) => (
											<li key={s.sessionId} className="font-medium">
												{s.label}
											</li>
										))}
									</ul>
								</>
							)}
							{coverage.mayHaveMore && (
								<p className="text-[11px] text-muted-foreground">{WORKLOG.mayHaveMore}</p>
							)}
						</section>
					)}
				</section>
			)}
		</div>
	);
}
