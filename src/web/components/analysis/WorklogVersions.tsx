import { useState } from "react";
import type { WorklogVersionEntry } from "../../../shared/analysis-worklog.js";
import { WORKLOG_EDIT } from "../../lib/analysis-copy.js";

const whenFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function versionTime(iso: string): string {
	const at = new Date(iso);
	return Number.isNaN(at.getTime()) ? iso : whenFormat.format(at);
}

function kindOf(entry: WorklogVersionEntry): string {
	return entry.editId === null
		? WORKLOG_EDIT.generated
		: WORKLOG_EDIT.editedByYou(entry.version ?? 0);
}

/** The day's generated logs and saved edits. A removed log is listed but can't be opened. */
export function WorklogVersions({
	versions,
	openedKey,
	onOpen,
}: {
	versions: WorklogVersionEntry[];
	/** `runId:editId` of the version opened from this list, if any. */
	openedKey: string | null;
	onOpen: (entry: WorklogVersionEntry) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	return (
		<section className="space-y-2">
			<button
				type="button"
				aria-expanded={expanded}
				aria-controls="wl-versions"
				onClick={() => setExpanded((v) => !v)}
				className="text-xs px-3 py-1 min-h-[44px] md:min-h-0 rounded border border-border hover:bg-muted"
			>
				{WORKLOG_EDIT.versions(versions.length)}
			</button>
			<div id="wl-versions" hidden={!expanded} className="space-y-1">
				<ul className="space-y-1">
					{versions.map((entry) => {
						const key = `${entry.runId}:${entry.editId ?? ""}`;
						return (
							<li key={key}>
								{entry.removed ? (
									<p className="px-3 py-2 text-xs text-muted-foreground">
										{WORKLOG_EDIT.removedEntry} · {versionTime(entry.createdAt)}
									</p>
								) : (
									<button
										type="button"
										onClick={() => onOpen(entry)}
										aria-current={openedKey === key ? "true" : undefined}
										className={`w-full text-left rounded border px-3 py-2 text-xs hover:bg-muted min-h-[44px] md:min-h-[32px] ${
											openedKey === key ? "border-primary bg-muted" : "border-border"
										}`}
									>
										<span className="font-medium">{kindOf(entry)}</span>
										<span className="text-muted-foreground"> · {versionTime(entry.createdAt)}</span>
										{entry.inUse && <span className="font-medium"> · {WORKLOG_EDIT.inUse}</span>}
									</button>
								)}
							</li>
						);
					})}
				</ul>
				<p className="text-[11px] text-muted-foreground">{WORKLOG_EDIT.keeps}</p>
			</div>
		</section>
	);
}
