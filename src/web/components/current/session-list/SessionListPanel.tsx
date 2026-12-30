import { type ReactNode, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { ActiveOperationalStatus } from "../../../../shared/session-state.js";
import type { Session } from "../../../../shared/types.js";
import { formatTimeAgo } from "../../../lib/utils.js";
import { StatusBadge } from "../../StatusBadge.js";
import type { ListSnapshot, ReadName, ReadState } from "./session-list-controller.js";
import { type ListModel, buildModel, statusOf } from "./session-list-model.js";

const READ_LABEL: Record<"waiting" | "error" | "recent", string> = {
	waiting: "waiting sessions",
	error: "error sessions",
	recent: "recent sessions",
};

/** Holds `value` as it was while `held` (pointer or focus on the list), so rows don't move under the pointer. */
export function useHeldValue<T>(value: T, held: boolean): T {
	const frozen = useRef(value);
	if (!held) frozen.current = value;
	return frozen.current;
}

const none = (state: ReadState<unknown>) => state.status === "loading" && state.value === null;

interface PanelProps {
	snapshot: ListSnapshot;
	search: string;
	statusFilter: ActiveOperationalStatus | null;
	currentId: string | null;
	onClear: () => void;
	onRetry: (name: ReadName) => void;
	onPick: () => void;
	headingId: string;
}

/** The session list's body: header with the active filter, groups, per-read errors, the dashboard link. */
export function SessionListPanel(props: PanelProps) {
	const { snapshot, search, statusFilter, currentId, onClear, onRetry, onPick, headingId } = props;
	const [held, setHeld] = useState(false);
	const live = buildModel({
		waiting: snapshot.waiting.value,
		error: snapshot.error.value,
		recent: snapshot.recent.value,
		current: snapshot.current.value,
		statusFilter,
		statsTruncated: snapshot.stats.value?.truncated === true,
	});
	const model = useHeldValue(live, held);
	const filtered = search !== "" || statusFilter !== null;
	const loading = none(snapshot.waiting) && none(snapshot.error) && none(snapshot.recent);
	const failedReads = (["waiting", "error", "recent"] as const).filter(
		(n) => snapshot[n].status === "failed",
	);
	const allFailed = failedReads.length === 3;
	const empty = !loading && !allFailed && model.rowCount === 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex-shrink-0 border-b border-border/60 px-3 py-2">
				<h2 id={headingId} className="text-sm font-semibold text-foreground">
					Sessions
				</h2>
				{filtered && (
					<p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
						<span>
							Filtered
							{search ? ` by "${search}"` : ""}
							{statusFilter ? `${search ? ", " : " to "}${statusFilter}` : ""}
						</span>
						<button
							type="button"
							onClick={onClear}
							className="min-h-11 text-primary underline-offset-2 hover:underline md:min-h-6"
						>
							Clear
						</button>
					</p>
				)}
			</div>
			<div
				className="min-h-0 flex-1 overflow-y-auto"
				onPointerEnter={() => setHeld(true)}
				onPointerLeave={() => setHeld(false)}
				onFocus={() => setHeld(true)}
				onBlur={(e) => {
					if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
				}}
			>
				{loading ? (
					<Skeleton />
				) : allFailed ? (
					<p className="px-3 py-4 text-sm text-muted-foreground" role="alert">
						Couldn't load sessions.{" "}
						<button
							type="button"
							onClick={() => {
								for (const n of failedReads) onRetry(n);
							}}
							className="min-h-11 text-primary underline-offset-2 hover:underline md:min-h-6"
						>
							Retry
						</button>
					</p>
				) : empty ? (
					<p className="px-3 py-4 text-sm text-muted-foreground">
						No sessions match
						{filtered && (
							<>
								{" "}
								<button
									type="button"
									onClick={onClear}
									className="min-h-11 text-primary underline-offset-2 hover:underline md:min-h-6"
								>
									Clear
								</button>
							</>
						)}
					</p>
				) : (
					<Groups model={model} currentId={currentId} onPick={onPick} />
				)}
				{!loading && !allFailed && failedReads.length > 0 && (
					<output className="block space-y-1 px-3 py-2">
						{failedReads.map((n) => (
							<p key={n} className="text-xs text-muted-foreground">
								Couldn't load {READ_LABEL[n]}.{" "}
								<button
									type="button"
									onClick={() => onRetry(n)}
									className="min-h-11 text-primary underline-offset-2 hover:underline md:min-h-6"
								>
									Retry
								</button>
							</p>
						))}
					</output>
				)}
				{model.countsNote && (
					<p className="px-3 py-2 text-xs text-muted-foreground">{model.countsNote}</p>
				)}
			</div>
			<div className="flex-shrink-0 border-t border-border/60 px-3 py-2">
				<Link
					to="/"
					onClick={onPick}
					className="inline-flex min-h-11 items-center text-sm text-primary underline-offset-2 hover:underline md:min-h-8"
				>
					See all on the dashboard
				</Link>
			</div>
		</div>
	);
}

function Skeleton(): ReactNode {
	return (
		<output className="block space-y-2 px-3 py-3" aria-label="Loading sessions">
			{[0, 1, 2, 3, 4].map((i) => (
				<div key={i} className="h-8 animate-pulse rounded bg-muted/50" />
			))}
		</output>
	);
}

function Groups({
	model,
	currentId,
	onPick,
}: {
	model: ListModel;
	currentId: string | null;
	onPick: () => void;
}) {
	return (
		<div>
			{model.groups
				.filter((g) => g.rows.length > 0 || (g.id === "needs" && model.needsNotes.length > 0))
				.map((g) => (
					<section key={g.id} aria-label={g.heading} className="py-1">
						<h3 className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{g.heading}
						</h3>
						<ul>
							{g.rows.map((row) => (
								<Row
									key={row.sessionId}
									row={row}
									current={row.sessionId === currentId}
									onPick={onPick}
								/>
							))}
						</ul>
						{g.id === "needs" &&
							model.needsNotes.map((note) => (
								<p key={note} className="px-3 py-1 text-xs text-muted-foreground">
									{note}
								</p>
							))}
					</section>
				))}
		</div>
	);
}

function Row({ row, current, onPick }: { row: Session; current: boolean; onPick: () => void }) {
	const status = statusOf(row);
	return (
		<li>
			<Link
				to={`/sessions/${row.sessionId}`}
				onClick={onPick}
				aria-current={current ? "page" : undefined}
				className={`flex min-h-11 flex-col justify-center gap-0.5 px-3 py-1 hover:bg-accent/50 md:min-h-9 ${
					current ? "bg-primary/10" : ""
				}`}
			>
				<span className="flex items-center justify-between gap-2">
					<span className="truncate text-sm text-foreground">{row.displayName}</span>
					<StatusBadge status={status} />
				</span>
				<span className="truncate text-[11px] text-muted-foreground">
					{[row.machine, formatTimeAgo(row.lastActivityAt)].filter(Boolean).join(" · ")}
				</span>
			</Link>
		</li>
	);
}
