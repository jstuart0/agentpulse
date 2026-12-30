import { useEffect, useRef, useState } from "react";
import type { SaveConflict } from "../../hooks/useWorklogDay.js";
import { WORKLOG, WORKLOG_EDIT } from "../../lib/analysis-copy.js";
import type { WorklogDraft } from "../../lib/worklog-draft.js";
import { type EditorCheck, helpLines } from "../../pages/worklog-edit-state.js";
import { CopyFallback } from "../CopyFallback.js";

export const BUTTON =
	"text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted aria-disabled:opacity-50";
export const PRIMARY_BUTTON =
	"text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border bg-primary text-primary-foreground aria-disabled:opacity-50";

const COPIED_MS = 2_000;

/** Copy, saying "Copied" for a moment; if the browser refuses the clipboard, the text to copy by hand. */
export function WorklogCopy({
	text,
	announce,
}: {
	text: string;
	announce: (message: string) => void;
}) {
	const [copied, setCopied] = useState(false);
	const [fallback, setFallback] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);

	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			setFallback(false);
			setCopied(true);
			announce(WORKLOG.copied);
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(false), COPIED_MS);
		} catch {
			setCopied(false);
			setFallback(true);
		}
	}

	return (
		<>
			<button type="button" onClick={() => void copy()} className={BUTTON}>
				{copied ? WORKLOG.copied : WORKLOG.copyButton}
			</button>
			{fallback && (
				<div className="basis-full">
					<CopyFallback text={text} onClose={() => setFallback(false)} />
				</div>
			)}
		</>
	);
}

/** The plain-text editor of one day's log. Escape does nothing, so a stray key can't lose text. */
export function WorklogEditor({
	draft,
	check,
	team,
	saving,
	saveError,
	conflict,
	announce,
	onType,
	onSave,
	onCancel,
	onSaveMine,
	onShowOther,
	onDiscardMine,
	onCloseRemoved,
}: {
	draft: WorklogDraft;
	check: EditorCheck;
	team: boolean;
	saving: boolean;
	saveError: string | null;
	conflict: SaveConflict | null;
	announce: (message: string) => void;
	onType: (text: string) => void;
	onSave: () => void;
	onCancel: () => void;
	onSaveMine: () => void;
	onShowOther: () => void;
	onDiscardMine: () => void;
	onCloseRemoved: () => void;
}) {
	const box = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		box.current?.focus();
	}, []);

	// A conflict or a removal appears under a tall box, possibly behind the sticky footer.
	const notice = useRef<HTMLDivElement>(null);
	const blocked = draft.removed ? "removed" : conflict ? "conflict" : null;
	useEffect(() => {
		if (blocked) notice.current?.scrollIntoView?.({ block: "center" });
	}, [blocked]);
	const other = useRef<HTMLElement>(null);
	useEffect(() => {
		if (conflict?.showOther) other.current?.scrollIntoView?.({ block: "center" });
	}, [conflict?.showOther]);

	// Over the cap or blank says why in view; "nothing changed" only to a screen reader.
	const visibleReason = check.reason && check.reason !== WORKLOG_EDIT.unchanged;

	return (
		<div className="space-y-2">
			<label htmlFor="wl-editor" className="block text-xs font-medium">
				{WORKLOG_EDIT.editorLabel(draft.date)}
			</label>
			<div id="wl-editor-help" className="space-y-1 text-[11px] text-muted-foreground">
				{helpLines(team, draft.editId === null).map((line) => (
					<p key={line}>{line}</p>
				))}
			</div>
			<textarea
				id="wl-editor"
				ref={box}
				value={draft.text}
				readOnly={saving || draft.removed}
				aria-describedby="wl-editor-help"
				onChange={(e) => onType(e.target.value)}
				onKeyDown={(e) => {
					if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
					e.preventDefault();
					onSave();
				}}
				className="w-full min-h-[50vh] rounded border border-input bg-background p-2 text-base md:text-xs text-foreground"
			/>
			{check.count && <p className="text-[11px] text-muted-foreground">{check.count}</p>}
			<div ref={notice} className="space-y-2 empty:hidden">
				{draft.removed && (
					<p role="alert" className="text-xs text-red-800 dark:text-red-300">
						{WORKLOG_EDIT.removed}
					</p>
				)}
				{!draft.removed && conflict && (
					<div className="space-y-2">
						<p role="alert" className="text-xs text-amber-800 dark:text-amber-300">
							{WORKLOG_EDIT.conflict}
						</p>
						<div className="flex flex-wrap gap-2">
							<button type="button" onClick={onSaveMine} aria-disabled={saving} className={BUTTON}>
								{WORKLOG_EDIT.saveMine}
							</button>
							<button
								type="button"
								onClick={onShowOther}
								aria-expanded={conflict.showOther}
								className={BUTTON}
							>
								{WORKLOG_EDIT.showOther}
							</button>
							<button type="button" onClick={onDiscardMine} className={BUTTON}>
								{WORKLOG_EDIT.discardMine}
							</button>
						</div>
						{conflict.showOther && (
							<section ref={other} aria-label={WORKLOG_EDIT.otherLabel} className="space-y-1">
								<h3 className="text-xs font-medium">{WORKLOG_EDIT.otherLabel}</h3>
								<pre className="max-h-64 overflow-y-auto rounded border border-border p-2 text-xs whitespace-pre-wrap [overflow-wrap:anywhere] font-sans">
									{conflict.otherText ?? WORKLOG_EDIT.removedEntry}
								</pre>
							</section>
						)}
					</div>
				)}
			</div>
			<div className="sticky bottom-0 space-y-2 border-t border-border bg-card py-3 md:static">
				{saveError && (
					<p role="alert" className="text-xs text-red-800 dark:text-red-300">
						{saveError}
					</p>
				)}
				{check.reason && !draft.removed && (
					<p
						id="wl-save-reason"
						className={visibleReason ? "text-xs text-red-800 dark:text-red-300" : "sr-only"}
					>
						{check.reason}
					</p>
				)}
				<div className="flex flex-col-reverse gap-2 md:flex-row md:justify-end">
					{draft.removed ? (
						<>
							<button type="button" onClick={onCloseRemoved} className={BUTTON}>
								{WORKLOG_EDIT.close}
							</button>
							<WorklogCopy text={draft.text} announce={announce} />
						</>
					) : (
						<>
							<button type="button" onClick={onCancel} className={BUTTON}>
								{WORKLOG_EDIT.cancel}
							</button>
							{/* In a conflict "Save mine and use it" is the save. */}
							{!conflict && (
								<button
									type="button"
									onClick={onSave}
									aria-disabled={!check.canSave}
									aria-describedby={check.reason ? "wl-save-reason" : undefined}
									className={PRIMARY_BUTTON}
								>
									{saving ? WORKLOG_EDIT.saving : WORKLOG_EDIT.save}
								</button>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	);
}
