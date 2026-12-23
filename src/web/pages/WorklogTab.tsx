import { useCallback, useEffect, useRef, useState } from "react";
import type {
	WorklogDayEntry,
	WorklogDayView,
	WorklogRefusalCode,
	WorklogSettings,
} from "../../shared/analysis-worklog.js";
import {
	WORKLOG,
	WORKLOG_DAY_BODY,
	WORKLOG_DAY_STATE_LABEL,
	WORKLOG_REFUSAL_LABEL,
} from "../lib/analysis-copy.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { ApiError, api } from "../lib/api.js";
import {
	WORKLOG_POLL_MS,
	coverageNote,
	generateState,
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
	const [days, setDays] = useState<WorklogDayEntry[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [view, setView] = useState<WorklogDayView | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const alive = useRef(true);

	const loadDays = useCallback(async () => {
		try {
			const res = await api.getWorklogDays();
			if (alive.current) setDays(res.days);
		} catch (err) {
			if (alive.current) setError(refusalText(err));
		}
	}, []);

	const loadDay = useCallback(async (date: string) => {
		try {
			const res = await api.getWorklogDay(date);
			if (alive.current) setView(res);
		} catch (err) {
			if (alive.current) setError(refusalText(err));
		}
	}, []);

	useEffect(() => {
		alive.current = true;
		api
			.getWorklogSettings()
			.then((s) => {
				if (!alive.current) return;
				setSettings(s);
				setEnabled(s.enabled);
				setZone(zoneDraft(s));
			})
			.catch((err) => alive.current && setError(refusalText(err)));
		void loadDays();
		return () => {
			alive.current = false;
		};
	}, [loadDays]);

	useEffect(() => {
		if (selected) void loadDay(selected);
		else setView(null);
	}, [selected, loadDay]);

	const polling = shouldPollWorklog(days, view);
	useEffect(() => {
		if (!polling) return;
		const timer = setInterval(() => {
			void loadDays();
			if (selected) void loadDay(selected);
		}, WORKLOG_POLL_MS);
		return () => clearInterval(timer);
	}, [polling, selected, loadDays, loadDay]);

	async function save() {
		setBusy(true);
		setError(null);
		setNote(null);
		try {
			const saved = await api.saveWorklogSettings({ enabled, timezone: zone.trim() });
			setSettings(saved);
			setZone(zoneDraft(saved));
			setNote(WORKLOG.saved);
		} catch (err) {
			setError(refusalText(err));
		} finally {
			setBusy(false);
		}
	}

	async function generate(date: string) {
		setBusy(true);
		setError(null);
		try {
			await api.generateWorklogDay(date);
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
	const generation = selected ? generateState(selected, settings, view, new Date(), busy) : null;
	const coverage = view ? coverageNote(view) : null;

	return (
		<div className="space-y-4">
			<p className="text-xs text-muted-foreground">{WORKLOG.intro}</p>

			{error && (
				<div
					role="alert"
					className="rounded border border-red-500/30 bg-red-500/10 text-red-300 p-3 text-xs"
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
				<label className="flex items-center gap-2 text-xs min-h-[32px]">
					<input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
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
						onChange={(e) => setZone(e.target.value)}
						className="text-xs rounded border border-border bg-background px-2 py-1 min-w-[12rem]"
					/>
					<datalist id="wl-zones">
						{zones.map((z) => (
							<option key={z} value={z} />
						))}
					</datalist>
					<button
						type="button"
						onClick={() => void save()}
						disabled={busy}
						className="text-xs px-3 py-1 rounded border border-border bg-primary text-primary-foreground disabled:opacity-50"
					>
						{WORKLOG.saveButton}
					</button>
				</div>
				<p className="text-[11px] text-muted-foreground">{WORKLOG.zoneHelp}</p>
				{zoneWillChange(settings, zone) && (
					<p className="text-[11px] text-amber-300">{WORKLOG.zoneChangeWarning}</p>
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
				{days.length === 0 ? (
					<p className="text-xs text-muted-foreground">{WORKLOG.noDays}</p>
				) : (
					<ul className="space-y-1">
						{days.map((d) => (
							<li key={d.date}>
								<button
									type="button"
									onClick={() => setSelected(d.date)}
									aria-current={selected === d.date}
									className="w-full text-left rounded border border-border bg-card px-3 py-2 text-xs hover:bg-muted min-h-[44px]"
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
					aria-label={WORKLOG.dayHeading(selected)}
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2 className="text-sm font-medium">{WORKLOG.dayHeading(selected)}</h2>
						{generation && (generation.ok || generation.reason !== null) && (
							<button
								type="button"
								onClick={() => void generate(selected)}
								disabled={!generation.ok}
								className="text-xs px-3 py-1 rounded border border-border hover:bg-muted disabled:opacity-50"
							>
								{view?.state === "none" ? WORKLOG.generateFirst : WORKLOG.generateButton}
							</button>
						)}
					</div>
					{generation?.reason && (
						<p className="text-[11px] text-muted-foreground">{generation.reason}</p>
					)}
					{view && view.state !== "log" && (
						<p className="text-xs">{WORKLOG_DAY_BODY[view.state]}</p>
					)}
					{view?.markdown && (
						<>
							<div className="flex gap-2">
								<button
									type="button"
									onClick={() => void copy(view.markdown ?? "")}
									className="text-xs px-3 py-1 rounded border border-border hover:bg-muted"
								>
									{WORKLOG.copyButton}
								</button>
								<button
									type="button"
									onClick={() => download(view.date, view.markdown ?? "")}
									className="text-xs px-3 py-1 rounded border border-border hover:bg-muted"
								>
									{WORKLOG.downloadButton}
								</button>
							</div>
							<pre className="text-xs whitespace-pre-wrap break-words font-sans">
								{view.markdown}
							</pre>
						</>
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
