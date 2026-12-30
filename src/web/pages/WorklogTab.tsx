import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
	WORKLOG_MANUAL_LIMIT,
	type WorklogDayEntry,
	type WorklogSettings,
} from "../../shared/analysis-worklog.js";
import { LoadError, WorklogDay } from "../components/analysis/WorklogDay.js";
import { useOwnershipUi } from "../hooks/useOwnershipUi.js";
import { analysisApi } from "../lib/analysis-api.js";
import { WORKLOG, WORKLOG_DAY_STATE_LABEL, WORKLOG_EDIT } from "../lib/analysis-copy.js";
import { ApiError } from "../lib/api.js";
import { viewerTag } from "../lib/prompt-draft-keys.js";
import { createRequestOrder } from "../lib/request-order.js";
import { changedDrafts, draftsRevision, subscribeDrafts } from "../lib/worklog-draft.js";
import { useUserStore } from "../stores/user-store.js";
import { refusalText } from "./worklog-edit-state.js";
import {
	WORKLOG_POLL_MS,
	browserZone,
	daysWithDrafts,
	daysWithYesterday,
	isKnownZone,
	zoneDraft,
	zoneWillChange,
} from "./worklog-view-state.js";

function zoneChoices(): string[] {
	const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
	try {
		return intl.supportedValuesOf?.("timeZone") ?? [];
	} catch {
		return [];
	}
}

/** The daily work log. Every string from the server, the log text included, is shown as React text, never markup. */
export function WorklogTab({ aiActive }: { aiActive: boolean }) {
	const [settings, setSettings] = useState<WorklogSettings | null>(null);
	const [enabled, setEnabled] = useState(false);
	const [zone, setZone] = useState("UTC");
	const [days, setDays] = useState<WorklogDayEntry[] | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [focusRequest, setFocusRequest] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [zoneError, setZoneError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [announcement, setAnnouncement] = useState({ text: "", count: 0 });
	const alive = useRef(true);
	const [daysOrder] = useState(createRequestOrder);

	const team = useOwnershipUi().showTeamCopy;
	const userId = useUserStore((s) => s.userId);
	const tag = viewerTag(userId);
	useSyncExternalStore(subscribeDrafts, draftsRevision, draftsRevision);

	// The count makes the same words twice in a row two announcements.
	const announce = useCallback(
		(text: string) => setAnnouncement((a) => ({ text, count: a.count + 1 })),
		[],
	);

	const loadDays = useCallback(async () => {
		const ticket = daysOrder.begin();
		try {
			const res = await analysisApi.getWorklogDays();
			if (alive.current && ticket.claim()) {
				setDays(res.days);
				setLoadError(null);
			}
		} catch (err) {
			if (alive.current && ticket.peek()) setLoadError(refusalText(err));
		}
	}, [daysOrder]);

	/** After a write: a list read begun before it can't put the old label back. */
	const reloadDays = useCallback(() => {
		daysOrder.markApplied();
		void loadDays();
	}, [daysOrder, loadDays]);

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

	const pendingDay = (days ?? []).some((d) => d.state === "pending");
	useEffect(() => {
		if (!pendingDay) return;
		const timer = setInterval(() => void loadDays(), WORKLOG_POLL_MS);
		return () => clearInterval(timer);
	}, [pendingDay, loadDays]);

	function retryLoads() {
		setLoadError(null);
		loadSettings();
		void loadDays();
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

	const zones = zoneChoices();
	const drafted = new Set(changedDrafts(tag).map((d) => d.date));
	const listed =
		days === null
			? null
			: daysWithDrafts(daysWithYesterday(days, settings, new Date()), [...drafted]);

	return (
		<div className="space-y-4">
			<p className="text-xs text-muted-foreground">{WORKLOG.intro}</p>
			<p className="text-[11px] text-muted-foreground">{WORKLOG.spendLine(WORKLOG_MANUAL_LIMIT)}</p>

			<output aria-live="polite" className="sr-only">
				{announcement.text}
				{announcement.count % 2 === 1 ? "\u00a0" : ""}
			</output>

			{loadError && <LoadError message={loadError} onRetry={retryLoads} />}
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
										setFocusRequest((n) => n + 1);
									}}
									aria-current={selected === d.date ? "true" : undefined}
									className={`w-full text-left rounded border px-3 py-2 text-xs hover:bg-muted min-h-[44px] ${
										selected === d.date ? "border-primary bg-muted" : "border-border bg-card"
									}`}
								>
									<span className="font-medium">{d.date}</span>
									<span className="text-muted-foreground">
										{" "}
										· {d.edited ? WORKLOG_EDIT.editedDay : WORKLOG_DAY_STATE_LABEL[d.state]}
										{drafted.has(d.date) && ` · ${WORKLOG_EDIT.unsavedMark}`}
									</span>
								</button>
							</li>
						))}
					</ul>
				)}
			</section>

			{selected && (
				<WorklogDay
					key={`${tag}|${selected}`}
					date={selected}
					tag={tag}
					team={team}
					settings={settings}
					focusRequest={focusRequest}
					aiActive={aiActive}
					announce={announce}
					onDaysChanged={reloadDays}
				/>
			)}
		</div>
	);
}
