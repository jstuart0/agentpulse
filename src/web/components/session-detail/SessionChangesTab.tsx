/** AGEN-183: the Changes tab. What it says and draws is decided in `file-changes-view.ts`. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cn, formatTimeAgo, parseDate } from "../../lib/utils.js";
import { DiffLines } from "./DiffLines.js";
import {
	COPY,
	FIRST_LINE_LIMIT,
	type FileRow,
	type FileStatus,
	MORE_LINES_STEP,
	type PromptSection,
	type SupportSubject,
	buildSections,
	displayPath,
	drawFile,
	editsPastLoaded,
	fileRowName,
	fileStatus,
	foundNothingYet,
	lineCountOf,
	olderAnnouncement,
	promptText,
	showMoreEditsLabel,
	supportNotes,
} from "./file-changes-view.js";
import { type Reveal, fileButton, revealFocus } from "./reveal-focus.js";
import {
	type FileChangesActions,
	type FileChangesState,
	useFileChanges,
} from "./useFileChanges.js";
import { useRefreshAnnouncements } from "./useRefreshAnnouncements.js";

const BUTTON =
	"min-h-[44px] rounded-md border border-border px-4 text-xs font-medium text-foreground hover:bg-accent md:min-h-0 md:py-1.5";

export interface SessionChangesTabProps {
	sessionId: string;
	cwd: string | null;
	agentType: string;
	managed: boolean;
	fork: boolean;
	newestEditId: number;
	reloadToken: unknown;
	announce: (text: string) => void;
}

export function SessionChangesTab(props: SessionChangesTabProps) {
	const scroller = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const { state, actions } = useFileChanges({
		sessionId: props.sessionId,
		fork: props.fork,
		newestEditId: props.newestEditId,
		reloadToken: props.reloadToken,
		atRest: () =>
			(scroller.current?.scrollTop ?? 0) === 0 && !list.current?.contains(document.activeElement),
	});
	return (
		<ChangesView
			key={props.sessionId}
			state={state}
			actions={actions}
			subject={{ agentType: props.agentType, managed: props.managed, fork: props.fork }}
			cwd={props.cwd}
			announce={props.announce}
			scrollerRef={scroller}
			listRef={list}
		/>
	);
}

export interface ChangesViewProps {
	state: FileChangesState;
	actions: FileChangesActions;
	subject: SupportSubject;
	cwd: string | null;
	announce: (text: string) => void;
	scrollerRef?: React.RefObject<HTMLDivElement | null>;
	listRef?: React.RefObject<HTMLDivElement | null>;
}

export function ChangesView(props: ChangesViewProps) {
	const { state, actions, subject, cwd, announce, scrollerRef, listRef } = props;
	const sections = useMemo(() => (state.list ? buildSections(state.list) : []), [state.list]);
	const hasOlder = state.list !== null && state.list.nextBeforeId !== null;
	const endNote = useRef<HTMLParagraphElement>(null);
	const firstHeading = useRef<HTMLHeadingElement>(null);
	const askedOlder = useRef(false);
	const [shownNew, setShownNew] = useState(0);
	const [quiet, setQuiet] = useState(false);

	// The button that was pressed goes away with the last page: focus moves to what replaced it.
	useEffect(() => {
		if (!hasOlder && askedOlder.current) {
			askedOlder.current = false;
			endNote.current?.focus();
		}
	}, [hasOlder]);

	useEffect(() => {
		if (shownNew === 0) return;
		scrollerRef?.current?.scrollTo({ top: 0 });
		firstHeading.current?.focus({ preventScroll: true });
	}, [shownNew, scrollerRef]);

	async function loadOlder() {
		if (state.older === "loading") return;
		askedOlder.current = true;
		announce("");
		setQuiet(false);
		const found = await actions.loadOlder();
		if (found === null) return;
		setQuiet(foundNothingYet(found));
		announce(olderAnnouncement(found));
	}

	useRefreshAnnouncements(state.held, state.refreshFailed, announce);

	return (
		<div className="flex h-full flex-col">
			<div ref={scrollerRef} className="min-h-0 flex-1 overflow-auto p-3 md:p-6">
				{supportNotes(subject).map((note) => (
					<p key={note} className="text-xs text-muted-foreground">
						{note}
					</p>
				))}
				{subject.fork ? null : state.phase === "loading" ? (
					<p aria-busy="true" className="mt-4 text-sm text-muted-foreground">
						{COPY.loading}
					</p>
				) : state.phase === "error" || !state.list ? (
					<div role="alert" className="mt-4 flex flex-wrap items-center gap-2">
						<p className="text-sm text-foreground">{COPY.loadFailed}</p>
						<button type="button" onClick={actions.retry} className={BUTTON}>
							{COPY.tryAgain}
						</button>
					</div>
				) : (
					<>
						<div ref={listRef} className="mt-4 space-y-5">
							{sections.map((section, index) => (
								<Section
									key={section.key}
									section={section}
									hasOlder={hasOlder}
									headingRef={index === 0 ? firstHeading : undefined}
									state={state}
									actions={actions}
									cwd={cwd}
								/>
							))}
						</div>
						<div className="mt-4 flex flex-wrap items-center gap-2">
							{(sections.length === 0 || !hasOlder) && (
								<p
									ref={endNote}
									tabIndex={-1}
									className={cn(
										"w-full text-muted-foreground",
										sections.length > 0 ? "text-xs" : "text-sm",
									)}
								>
									{sections.length > 0 ? COPY.end : hasOlder ? COPY.noneLatest : COPY.noneAtAll}
								</p>
							)}
							{quiet && hasOlder && (
								<p className="w-full text-sm text-foreground">{COPY.quietStretch}</p>
							)}
							{hasOlder && (
								<button
									type="button"
									onClick={() => void loadOlder()}
									aria-disabled={state.older === "loading"}
									className={cn(BUTTON, state.older === "loading" && "opacity-60")}
								>
									{state.older === "loading" ? COPY.loadingOlder : COPY.loadOlder}
								</button>
							)}
							{state.older === "failed" && (
								<p role="alert" className="text-xs text-foreground">
									{COPY.olderFailed}
								</p>
							)}
						</div>
					</>
				)}
			</div>
			{/* Below the list, so that appearing covers none of it and moves none of it. */}
			{(state.held || state.refreshFailed) && (
				<div className="flex shrink-0 flex-col items-center gap-1 border-t border-border px-3 py-2">
					{state.held && (
						<button
							type="button"
							onClick={() => {
								actions.showNew();
								setShownNew((n) => n + 1);
							}}
							className={cn(
								BUTTON,
								"border-primary bg-primary text-primary-foreground hover:bg-primary/90",
							)}
						>
							{COPY.showNew}
						</button>
					)}
					{state.refreshFailed && state.list && (
						<p className="text-center text-xs text-foreground">{COPY.refreshFailed}</p>
					)}
				</div>
			)}
		</div>
	);
}

function Section({
	section,
	hasOlder,
	headingRef,
	state,
	actions,
	cwd,
}: {
	section: PromptSection;
	hasOlder: boolean;
	headingRef?: React.RefObject<HTMLHeadingElement | null>;
	state: FileChangesState;
	actions: FileChangesActions;
	cwd: string | null;
}) {
	const { prompt } = section;
	return (
		<section>
			<h2
				ref={headingRef}
				tabIndex={-1}
				className="line-clamp-2 break-words text-sm font-medium text-foreground"
			>
				{prompt ? (
					<>
						<time
							dateTime={new Date(parseDate(prompt.createdAt)).toISOString()}
							className="mr-2 text-xs font-normal text-muted-foreground"
						>
							{formatTimeAgo(prompt.createdAt)}
						</time>
						{promptText(prompt)}
					</>
				) : hasOlder ? (
					COPY.furtherBack
				) : (
					COPY.beforeFirst
				)}
			</h2>
			{section.noneConfirmed && (
				<p className="mt-1 text-xs text-muted-foreground">{COPY.noneConfirmed}</p>
			)}
			{section.summary && <p className="mt-1 text-xs text-muted-foreground">{section.summary}</p>}
			{section.bucketLines.map((line) => (
				<p key={line} className="mt-1 text-xs text-muted-foreground">
					{line}
				</p>
			))}
			{section.files.length > 0 && (
				<ul className="mt-2 divide-y divide-border rounded-md border border-border">
					{section.files.map((row) => (
						<File
							key={row.key}
							row={row}
							cwd={cwd}
							open={state.open.has(row.key)}
							state={state}
							actions={actions}
						/>
					))}
				</ul>
			)}
		</section>
	);
}

function File({
	row,
	cwd,
	open,
	state,
	actions,
}: {
	row: FileRow;
	cwd: string | null;
	open: boolean;
	state: FileChangesState;
	actions: FileChangesActions;
}) {
	const panel = useId();
	return (
		<li>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={panel}
				aria-label={fileRowName(row, cwd)}
				onClick={() => actions.toggle(row.key)}
				className="flex min-h-[44px] w-full flex-col justify-center px-2 py-2 text-left hover:bg-accent/50 md:min-h-0"
			>
				<span className="flex w-full items-start gap-2">
					<span aria-hidden="true" className="w-3 shrink-0 text-xs text-muted-foreground">
						{open ? "▾" : "▸"}
					</span>
					<span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3">
						<span className="min-w-0 break-all font-mono text-xs text-foreground">
							{displayPath(row.path, cwd)}
							{row.movedTo && ` → ${displayPath(row.movedTo, cwd)}`}
						</span>
						<span className="text-xs text-muted-foreground">{row.counts}</span>
					</span>
				</span>
			</button>
			<div id={panel} hidden={!open} className="border-t border-border px-2 py-2">
				{open && (
					<OpenFile
						row={row}
						details={state.details}
						status={fileStatus(row.editIds, state)}
						onMore={(from) => actions.showMoreEdits(row.key, from)}
						onRetry={() => actions.retryDetails(row.key)}
					/>
				)}
			</div>
		</li>
	);
}

export function OpenFile({
	row,
	details,
	status,
	onMore,
	onRetry,
}: {
	row: FileRow;
	details: FileChangesState["details"];
	status: FileStatus;
	onMore: (from?: number) => void;
	onRetry: () => void;
}) {
	const [limit, setLimit] = useState(FIRST_LINE_LIMIT);
	const ids = row.editIds.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: `ids` stands for the row, which is rebuilt on every read
	const edits = useMemo(() => drawFile(row, details), [ids, row.path, details]);
	const total = lineCountOf(edits);
	let left = limit;
	const root = useRef<HTMLDivElement>(null);
	const reveal = useRef<Reveal | null>(null);
	useEffect(() => {
		if (reveal.current && root.current && revealFocus(root.current, reveal.current)) {
			reveal.current = null;
		}
	});

	function hold(next: Reveal) {
		reveal.current = next;
		if (root.current) fileButton(root.current)?.focus({ preventScroll: true });
	}

	/** Asks for edits and makes room to show them; `from` is the first one that will arrive. */
	function ask(from: number | undefined, load: () => void) {
		setLimit((held) => Math.max(held, total + FIRST_LINE_LIMIT));
		if (from !== undefined) hold({ edit: from });
		load();
	}
	const firstUnloaded = () => row.editIds.find((id) => !details.has(id));

	return (
		<div ref={root} className="space-y-3">
			{edits.map((edit) => {
				// Past the line limit nothing may follow: it would read as next to what is shown.
				if (left <= 0 && (edit.blocks.length > 0 || edit.missing)) return null;
				return (
					<div key={edit.eventId} data-edit={edit.missing ? undefined : edit.eventId}>
						{edit.heading && (
							<h3 className="text-xs font-medium text-foreground">{edit.heading}</h3>
						)}
						{edit.notes.map((note) => (
							<p key={note} className="text-xs italic text-muted-foreground">
								{note}
							</p>
						))}
						{edit.blocks.map((block, index) => {
							if (left <= 0) return null;
							const room = left;
							left -= block.lines.length;
							return (
								<div
									// biome-ignore lint/suspicious/noArrayIndexKey: the blocks of a recorded edit never reorder
									key={index}
									className="mt-1 border-l border-border/50 pl-2 font-mono text-[12px] leading-5"
								>
									{block.note && <p className="italic text-muted-foreground">{block.note}</p>}
									<DiffLines lines={block.lines} limit={room} />
								</div>
							);
						})}
						{edit.missing && !status.loading && !status.failed && (
							<button
								type="button"
								onClick={() => ask(edit.missing?.from, () => onMore(edit.missing?.from))}
								className={cn(BUTTON, "mt-1")}
							>
								{edit.missing.button}
							</button>
						)}
					</div>
				);
			})}
			{total > limit && (
				<button
					type="button"
					onClick={() => {
						hold({ line: limit });
						setLimit(limit + MORE_LINES_STEP);
					}}
					className={BUTTON}
				>
					{COPY.showMoreLines}
				</button>
			)}
			{status.loading && (
				<p aria-busy="true" className="text-xs text-muted-foreground">
					{COPY.loading}
				</p>
			)}
			{status.failed && (
				<div role="alert" className="flex flex-wrap items-center gap-2">
					<p className="text-xs text-foreground">{COPY.loadFailed}</p>
					<button type="button" onClick={() => ask(firstUnloaded(), onRetry)} className={BUTTON}>
						{COPY.tryAgain}
					</button>
				</div>
			)}
			{status.more > 0 && edits.length > 0 && total <= limit && (
				<button
					type="button"
					onClick={() => ask(editsPastLoaded(row.editIds, details)[0], () => onMore())}
					className={BUTTON}
				>
					{showMoreEditsLabel(status.more)}
				</button>
			)}
		</div>
	);
}
