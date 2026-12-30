import "../lib/watcher-api-errors.js";
import { useCallback, useEffect, useState } from "react";
import { AiGatedPage } from "../components/AiGatedPage.js";
import { LabsBadge } from "../components/LabsBadge.js";
import { PageShell } from "../components/PageShell.js";
import { SkeletonCardList } from "../components/SkeletonCard.js";
import { ActionRequestCard } from "../components/inbox/ActionRequestCard.js";
import { FailedProposalCard } from "../components/inbox/FailedProposalCard.js";
import { HitlCard } from "../components/inbox/HitlCard.js";
import { RiskyCard } from "../components/inbox/RiskyCard.js";
import { StuckCard } from "../components/inbox/StuckCard.js";
import { WatcherReportCard } from "../components/inbox/WatcherReportCard.js";
import { AI_ANSWER_UNAVAILABLE } from "../lib/ai-gate.js";
import { plainErrorMessage } from "../lib/api-errors.js";
import { type ActionRequestDecision, type Inbox, type InboxWorkItem, api } from "../lib/api.js";
import { useInboxSignalStore } from "../stores/inbox-signal-store.js";

const INBOX_SUBTITLE = "Open AI work items across all sessions. Pinned by severity.";

/**
 * Per-kind display labels for the filter select (longLabel) and the footer
 * ribbon (shortLabel). Typed as Record<InboxWorkItem["kind"], …> so TypeScript
 * fails compilation if any kind is added to the union without a matching entry.
 * Object.keys(KIND_META) is narrowed back to InboxWorkItem["kind"][] at the
 * two call sites below — safe because the exhaustive Record guarantees the keys
 * are exactly the union members.
 */
const KIND_META: Record<InboxWorkItem["kind"], { shortLabel: string; longLabel: string }> = {
	hitl: { shortLabel: "hitl", longLabel: "HITL" },
	stuck: { shortLabel: "stuck", longLabel: "Stuck" },
	risky: { shortLabel: "risky", longLabel: "Risky" },
	failed_proposal: { shortLabel: "failed", longLabel: "Failed" },
	watcher_report: { shortLabel: "reports", longLabel: "Watcher reports" },
	action_launch: { shortLabel: "launches", longLabel: "Launch requests" },
	action_add_project: { shortLabel: "projects", longLabel: "Project requests" },
	action_session_stop: { shortLabel: "stops", longLabel: "Session stop" },
	action_session_archive: { shortLabel: "archives", longLabel: "Session archive" },
	action_session_delete: { shortLabel: "deletes", longLabel: "Session delete" },
	action_edit_project: { shortLabel: "proj-edits", longLabel: "Edit project" },
	action_delete_project: { shortLabel: "proj-deletes", longLabel: "Delete project" },
	action_edit_template: { shortLabel: "tmpl-edits", longLabel: "Edit template" },
	action_delete_template: { shortLabel: "tmpl-deletes", longLabel: "Delete template" },
	action_add_channel: { shortLabel: "channels", longLabel: "Add channel" },
	action_create_alert_rule: { shortLabel: "alert-rules", longLabel: "Alert rules" },
	action_create_freeform_alert_rule: {
		shortLabel: "freeform-alerts",
		longLabel: "Freeform alerts",
	},
	action_bulk_session: { shortLabel: "bulk", longLabel: "Bulk actions" },
};

/**
 * The inbox. Pulls the discriminated-union work items from the
 * server-side read model and renders each kind with its own card layout.
 */
export function InboxPage() {
	const [reads, setReads] = useState(0);
	return (
		<AiGatedPage page="inbox" title="Needs your attention" onRetry={() => setReads((n) => n + 1)}>
			{({ interactive }) => <InboxView key={reads} interactive={interactive} />}
		</AiGatedPage>
	);
}

function InboxView({ interactive }: { interactive: boolean }) {
	const disabledReason = interactive ? null : AI_ANSWER_UNAVAILABLE;
	const [inbox, setInbox] = useState<Inbox | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const inboxVersion = useInboxSignalStore((s) => s.version);
	const [kindFilter, setKindFilter] = useState<InboxWorkItem["kind"] | "all">("all");

	const reload = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const data = await api.getAiInbox({
				kinds: kindFilter === "all" ? undefined : [kindFilter],
			});
			setInbox(data);
		} catch (err) {
			setError(plainErrorMessage(err));
		} finally {
			setLoading(false);
		}
	}, [kindFilter]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: inboxVersion is the trigger: the server said the inbox changed
	useEffect(() => {
		void reload();
	}, [reload, inboxVersion]);

	async function handleHitlDecide(
		id: string,
		action: "approve" | "decline",
		promptSha256: string | null,
	) {
		try {
			await api.decideInboxHitl(id, { action, promptSha256 });
		} finally {
			// A refusal (out of date, expired, already answered) also means the card is stale.
			reload();
		}
	}

	async function handleActionDecide(id: string, decision: ActionRequestDecision) {
		await api.decideActionRequest(id, { decision });
		reload();
	}

	async function handleSnooze(id: string, kind: InboxWorkItem["kind"], durationMs: number) {
		await api.snoozeInboxItem({ kind, targetId: id, durationMs });
		reload();
	}

	function renderCard(item: InboxWorkItem) {
		switch (item.kind) {
			case "hitl":
				return (
					<HitlCard
						key={`${item.kind}:${item.id}`}
						item={item}
						onDecide={handleHitlDecide}
						disabledReason={disabledReason}
					/>
				);
			case "stuck":
				return <StuckCard key={`${item.kind}:${item.id}`} item={item} />;
			case "risky":
				return <RiskyCard key={`${item.kind}:${item.id}`} item={item} />;
			case "failed_proposal":
				return (
					<FailedProposalCard key={`${item.kind}:${item.id}`} item={item} onSnooze={handleSnooze} />
				);
			case "watcher_report":
				return (
					<WatcherReportCard key={`${item.kind}:${item.id}`} item={item} onSnooze={handleSnooze} />
				);
			case "action_session_stop":
			case "action_session_archive":
			case "action_session_delete":
			case "action_launch":
			case "action_add_project":
			case "action_add_channel":
			case "action_create_alert_rule":
			case "action_create_freeform_alert_rule":
			case "action_edit_project":
			case "action_edit_template":
			case "action_delete_project":
			case "action_delete_template":
			case "action_bulk_session":
				return (
					<ActionRequestCard
						key={`${item.kind}:${item.id}`}
						item={item}
						onDecide={handleActionDecide}
						disabledReason={disabledReason}
					/>
				);
		}
	}

	const inboxActions = (
		<>
			<select
				value={kindFilter}
				onChange={(e) => setKindFilter(e.target.value as typeof kindFilter)}
				className="rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
			>
				<option value="all">All kinds</option>
				{(Object.keys(KIND_META) as InboxWorkItem["kind"][]).map((k) => (
					<option key={k} value={k}>
						{KIND_META[k].longLabel}
					</option>
				))}
			</select>
			<button
				type="button"
				onClick={() => void reload()}
				disabled={loading}
				aria-busy={loading}
				className="flex items-center gap-1.5 text-xs px-3 py-1 rounded border border-border bg-background hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
			>
				{loading && (
					<span
						className="w-3 h-3 rounded-full border-2 border-current border-t-transparent animate-spin"
						aria-hidden="true"
					/>
				)}
				Refresh
			</button>
		</>
	);

	return (
		<PageShell
			page="inbox"
			classic={{ outer: "p-4 md:p-6 space-y-4 max-w-5xl mx-auto" }}
			subtitle={INBOX_SUBTITLE}
			action={inboxActions}
			badge={<LabsBadge />}
			classicHeader={
				<header className="flex items-center justify-between gap-2">
					<div>
						<div className="flex items-center gap-2">
							<h1 className="text-xl font-semibold">Needs your attention</h1>
							<LabsBadge />
						</div>
						<p className="text-xs text-muted-foreground">{INBOX_SUBTITLE}</p>
					</div>
					<div className="flex items-center gap-2">{inboxActions}</div>
				</header>
			}
		>
			{error && (
				<div className="rounded border border-red-500/30 bg-red-500/10 text-red-300 p-3 text-xs">
					{error}
				</div>
			)}

			{notice && (
				<div className="flex items-start justify-between gap-2 rounded border border-border bg-card p-3 text-xs">
					<output>{notice}</output>
					<button
						type="button"
						onClick={() => setNotice(null)}
						className="text-muted-foreground hover:text-foreground"
						aria-label="Dismiss"
					>
						Dismiss
					</button>
				</div>
			)}

			{loading ? (
				<output aria-label="Loading inbox items">
					<SkeletonCardList count={4} lines={3} />
				</output>
			) : inbox && inbox.items.length === 0 ? (
				<div className="rounded border border-border bg-card p-6 text-center text-sm text-muted-foreground">
					Inbox empty. Nothing needs your attention.
				</div>
			) : (
				<div className="space-y-3">{inbox?.items.map((item) => renderCard(item))}</div>
			)}

			{inbox && (
				<footer className="pt-2 text-xs text-muted-foreground flex flex-wrap items-center gap-3">
					<span>total: {inbox.total}</span>
					{(Object.keys(KIND_META) as InboxWorkItem["kind"][])
						.filter((k) => (inbox.byKind[k] ?? 0) > 0)
						.map((k) => (
							<span key={k}>
								{KIND_META[k].shortLabel}: {inbox.byKind[k]}
							</span>
						))}
				</footer>
			)}
		</PageShell>
	);
}
