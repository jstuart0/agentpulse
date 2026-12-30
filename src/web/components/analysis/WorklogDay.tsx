import { useEffect, useRef } from "react";
import type { WorklogSettings } from "../../../shared/analysis-worklog.js";
import { useWorklogDay } from "../../hooks/useWorklogDay.js";
import {
	WORKLOG,
	WORKLOG_DAY_BODY,
	WORKLOG_DAY_STATE_LABEL,
	WORKLOG_EDIT,
} from "../../lib/analysis-copy.js";
import {
	deleteDialogLines,
	editorCheck,
	newerLine,
	showVersions,
	staysInUseLine,
	versionName,
	versionTime,
} from "../../pages/worklog-edit-state.js";
import {
	coverageNote,
	generateState,
	lastAttemptNote,
	worklogFileName,
} from "../../pages/worklog-view-state.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { ReportBody } from "./ReportBody.js";
import { BUTTON, WorklogCopy, WorklogEditor } from "./WorklogEditor.js";
import { WorklogVersions } from "./WorklogVersions.js";

const HEADING_ID = "wl-day-heading";

export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
	return (
		<div
			role="alert"
			className="flex flex-wrap items-center gap-2 rounded border border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300 p-3 text-xs"
		>
			<span>{message}</span>
			<button
				type="button"
				onClick={onRetry}
				className="px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-background hover:bg-muted text-foreground"
			>
				{WORKLOG.retry}
			</button>
		</div>
	);
}

function download(date: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = worklogFileName(date);
	link.click();
	URL.revokeObjectURL(url);
}

/** The offer made when Edit is pressed while this log has unsaved text. */
function DraftOffer({
	onContinue,
	onReplace,
	onDismiss,
}: {
	onContinue: () => void;
	onReplace: () => void;
	onDismiss: () => void;
}) {
	const first = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		first.current?.focus();
	}, []);
	return (
		<div className="space-y-2 rounded border border-amber-500/40 p-3">
			<p className="text-xs">{WORKLOG_EDIT.unsaved}</p>
			<div className="flex flex-wrap gap-2">
				<button ref={first} type="button" onClick={onContinue} className={BUTTON}>
					{WORKLOG_EDIT.continueDraft}
				</button>
				<button type="button" onClick={onReplace} className={BUTTON}>
					{WORKLOG_EDIT.replace}
				</button>
				<button type="button" onClick={onDismiss} className={BUTTON}>
					{WORKLOG_EDIT.cancel}
				</button>
			</div>
		</div>
	);
}

export function WorklogDay({
	date,
	tag,
	team,
	settings,
	focusRequest,
	aiActive,
	announce,
	onDaysChanged,
}: {
	date: string;
	tag: string;
	team: boolean;
	settings: WorklogSettings | null;
	/** Counts the person's picks of this day: each one moves focus to its heading. */
	focusRequest: number;
	/** False while AI is paused or off: Generate is shown disabled with the reason. */
	aiActive: boolean;
	announce: (message: string) => void;
	onDaysChanged: () => void;
}) {
	const day = useWorklogDay({ date, tag, announce, onDaysChanged });
	const { view, opened, shown, draft, focus } = day;
	const heading = useRef<HTMLHeadingElement>(null);
	const editButton = useRef<HTMLButtonElement>(null);
	const handledRequest = useRef(0);

	const ready = view !== null;
	useEffect(() => {
		if (!ready || handledRequest.current === focusRequest) return;
		handledRequest.current = focusRequest;
		heading.current?.focus();
		heading.current?.scrollIntoView?.({ block: "start" });
	}, [ready, focusRequest]);

	useEffect(() => {
		if (!focus) return;
		if (focus.target === "edit" && editButton.current) editButton.current.focus();
		else heading.current?.focus();
	}, [focus]);

	const generation = generateState(date, settings, view, new Date(), day.busy, aiActive);
	const offered = generation.ok || generation.reason !== null || generation.generating;
	const coverage = view ? coverageNote(view) : null;
	const attemptNote = view ? lastAttemptNote(view) : null;
	const newer = view ? newerLine(view, opened !== null) : null;
	const onScreen = opened ?? view;
	const report = onScreen?.run?.kind === "run" ? onScreen.run : null;
	const edit = onScreen?.edit ?? null;
	const openedRemoved = opened !== null && opened.run.kind !== "run";
	const banners = draft ? [] : day.drafts.filter((d) => d.runId !== day.offer);
	const versions = view?.versions ?? [];
	const openedName =
		opened?.run.kind === "run"
			? versionName(versions, opened.run.id, opened.edit?.id ?? null)
			: null;

	const chooseNewer = async () => {
		const entry = versions.find((v) => v.runId === newer?.runId && v.editId === null);
		if (!entry) return;
		if (newer?.choose) await day.choose(entry.runId, null);
		else await day.openVersion(entry);
	};

	return (
		<section
			className="rounded border border-border bg-card p-3 space-y-3 [overflow-wrap:anywhere]"
			aria-labelledby={HEADING_ID}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2
					id={HEADING_ID}
					ref={heading}
					tabIndex={-1}
					className="text-sm font-medium rounded focus-visible:ring-2 focus-visible:ring-ring outline-none"
				>
					{WORKLOG.dayHeading(date)}
				</h2>
				{offered && (
					<button
						type="button"
						onClick={() => generation.ok && void day.generate()}
						aria-disabled={!generation.ok}
						aria-describedby={generation.reason ? "wl-generate-reason" : undefined}
						className={BUTTON}
					>
						{generation.generating
							? WORKLOG.generating
							: view?.state === "none"
								? WORKLOG.generateFirst
								: WORKLOG.generateButton}
					</button>
				)}
			</div>
			{view && staysInUseLine(view) && (generation.ok || generation.generating) && (
				<p className="text-[11px] text-muted-foreground">{staysInUseLine(view)}</p>
			)}
			{generation.reason && (
				<p id="wl-generate-reason" className="text-[11px] text-muted-foreground">
					{generation.reason}
				</p>
			)}
			{day.loadError && <LoadError message={day.loadError} onRetry={() => void day.reload()} />}
			{day.error && (
				<p role="alert" className="text-xs text-red-800 dark:text-red-300">
					{day.error}
				</p>
			)}
			{day.notice && <p className="text-xs text-amber-800 dark:text-amber-300">{day.notice}</p>}
			{/* Not a live region: the page's announcer has already said it. */}
			{day.confirmation && <p className="text-xs font-medium">{day.confirmation}</p>}
			{view && (
				<p className="text-xs">
					{view.state === "log" ? WORKLOG_DAY_STATE_LABEL.log : WORKLOG_DAY_BODY[view.state]}
				</p>
			)}
			{attemptNote && <p className="text-xs text-red-800 dark:text-red-300">{attemptNote}</p>}
			{view?.timezone && (
				<p className="text-[11px] text-muted-foreground">{WORKLOG.dayZone(view.timezone)}</p>
			)}
			{newer && !draft && (
				<div className="flex flex-wrap items-center gap-2">
					<p className="text-xs text-muted-foreground">{newer.text}</p>
					{newer.runId && (
						<button
							type="button"
							onClick={() => void chooseNewer()}
							aria-disabled={day.busy}
							className={BUTTON}
						>
							{newer.choose ? WORKLOG_EDIT.useNew : WORKLOG_EDIT.viewIt}
						</button>
					)}
				</div>
			)}

			{banners.map((d) => (
				<div key={d.runId} className="space-y-2 rounded border border-amber-500/40 p-3">
					<p className="text-xs">
						{banners.length > 1
							? WORKLOG_EDIT.unsavedFrom(
									versionTime(
										versions.find((v) => v.runId === d.runId && v.editId === null)?.createdAt ??
											d.date,
									),
								)
							: WORKLOG_EDIT.unsaved}
					</p>
					<div className="flex flex-wrap gap-2">
						<button type="button" onClick={() => day.continueDraft(d.runId)} className={BUTTON}>
							{WORKLOG_EDIT.continueDraft}
						</button>
						<button type="button" onClick={() => day.discardDraft(d.runId)} className={BUTTON}>
							{WORKLOG_EDIT.discard}
						</button>
					</div>
				</div>
			))}

			{draft ? (
				<WorklogEditor
					key={draft.runId}
					draft={draft}
					check={editorCheck(draft, day.saving)}
					team={team}
					saving={day.saving}
					saveError={day.saveError}
					conflict={day.conflict}
					announce={announce}
					onType={day.type}
					onSave={() => void day.save()}
					onCancel={day.cancel}
					onSaveMine={() => void day.saveMine()}
					onShowOther={day.showOther}
					onDiscardMine={day.discardMine}
					onCloseRemoved={day.closeRemoved}
				/>
			) : (
				<>
					{opened && (
						<div className="flex flex-wrap items-center gap-2">
							<p className="text-xs font-medium basis-full">
								{openedRemoved
									? WORKLOG_DAY_BODY.tombstone
									: `${openedName ? `${openedName}. ` : ""}${WORKLOG_EDIT.notInUse}`}
							</p>
							{shown && (
								<button
									type="button"
									onClick={() => void day.choose(shown.runId, shown.editId)}
									aria-disabled={day.busy}
									className={BUTTON}
								>
									{WORKLOG_EDIT.use}
								</button>
							)}
							<button type="button" onClick={day.closeVersion} className={BUTTON}>
								{WORKLOG_EDIT.back}
							</button>
						</div>
					)}
					{shown && (
						<div className="flex flex-wrap gap-2">
							{shown.canEdit && (
								<button ref={editButton} type="button" onClick={day.startEdit} className={BUTTON}>
									{WORKLOG_EDIT.edit}
								</button>
							)}
							<WorklogCopy
								key={`${shown.runId}:${shown.editId ?? ""}`}
								text={shown.copyText}
								announce={announce}
							/>
							<button
								type="button"
								onClick={() => download(date, shown.downloadText)}
								className={BUTTON}
							>
								{WORKLOG.downloadButton}
							</button>
							{shown.editId && shown.canEdit && (
								<button type="button" onClick={day.askDelete} className={BUTTON}>
									{WORKLOG_EDIT.deleteEdit}
								</button>
							)}
						</div>
					)}
					{day.offer && (
						<DraftOffer
							onContinue={() => day.offer && day.continueDraft(day.offer)}
							onReplace={day.replaceDraft}
							onDismiss={day.dismissOffer}
						/>
					)}
					{edit ? (
						<div className="space-y-2">
							<p className="text-xs font-medium">{WORKLOG_EDIT.editedBanner}</p>
							<div className="text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
								{edit.text}
							</div>
						</div>
					) : report?.report ? (
						<ReportBody report={report.report} coverage={report.coverage} />
					) : (
						onScreen?.markdown && (
							<div className="text-xs whitespace-pre-wrap break-words">{onScreen.markdown}</div>
						)
					)}
					{coverage && !opened && !edit && (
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
					{view && showVersions(view) && (
						<WorklogVersions
							versions={versions}
							openedKey={
								opened?.run.kind === "run" ? `${opened.run.id}:${opened.edit?.id ?? ""}` : null
							}
							onOpen={(entry) => void day.openVersion(entry)}
						/>
					)}
				</>
			)}

			{day.discardAsk && (
				<ConfirmDialog
					title={WORKLOG_EDIT.discardTitle}
					confirmLabel={WORKLOG_EDIT.discard}
					cancelLabel={WORKLOG_EDIT.keepText}
					destructive
					fallbackFocusId={HEADING_ID}
					onConfirm={day.confirmDiscard}
					onCancel={day.dismissDiscard}
				>
					<p>{WORKLOG_EDIT.discardBody}</p>
				</ConfirmDialog>
			)}
			{day.deleteAsk && (
				<ConfirmDialog
					title={WORKLOG_EDIT.deleteTitle}
					confirmLabel={WORKLOG_EDIT.deleteConfirm}
					destructive
					busy={day.deleteAsk.busy}
					error={day.deleteAsk.error}
					fallbackFocusId={HEADING_ID}
					onConfirm={() => void day.confirmDelete()}
					onCancel={day.cancelDelete}
				>
					{deleteDialogLines(day.deleteAsk.inUse, day.deleteAsk.hasDraft, day.deleteAsk.name).map(
						(line) => (
							<p key={line}>{line}</p>
						),
					)}
				</ConfirmDialog>
			)}
		</section>
	);
}
