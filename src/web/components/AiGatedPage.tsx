import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAiGate } from "../hooks/useAiGate.js";
import { type AiGate, type AiNotice, type AiPage, aiNotice, aiPageView } from "../lib/ai-gate.js";
import { PAGE_REGISTRY, PAGE_WIDTH_CLASS } from "../lib/page-registry.js";
import { LabsBadge } from "./LabsBadge.js";
import { PageHeading } from "./PageHeading.js";
import { SkeletonCardList } from "./SkeletonCard.js";

const buttonClass =
	"inline-flex min-h-[44px] items-center rounded border border-border bg-background px-3 py-1 text-xs text-foreground hover:bg-muted md:min-h-0";

/** One notice for "AI isn't available here": what is off, what the page does, who can turn it on. Not an alert: nothing broke. */
export function AiNoticeCard({
	notice,
	onRetry,
	compact = false,
}: {
	notice: AiNotice;
	onRetry?: () => void;
	compact?: boolean;
}) {
	return (
		<section
			aria-label={notice.title}
			className={`rounded border border-border bg-card text-sm ${compact ? "p-3" : "p-6"}`}
		>
			<output className="block">
				<p className="font-medium text-foreground">{notice.title}</p>
				<p className="mt-1 text-xs text-muted-foreground">{notice.body}</p>
			</output>
			<div className="mt-3 flex flex-wrap items-center gap-2">
				{notice.action && (
					<Link to={notice.action.to} className={buttonClass}>
						{notice.action.label}
					</Link>
				)}
				{notice.docs && (
					<a href={notice.docs.href} target="_blank" rel="noreferrer" className={buttonClass}>
						{notice.docs.label}
					</a>
				)}
				{notice.retry && onRetry && (
					<button type="button" onClick={onRetry} className={buttonClass}>
						Retry
					</button>
				)}
			</div>
		</section>
	);
}

/**
 * Wraps an AI page: while AI is available (or not yet known) it renders the page as it always was; otherwise the
 * notice stands in for the content, or sits above it where stored content stays readable. `interactive` is false
 * wherever starting AI work would only fail.
 */
export function AiGatedPage({
	page,
	title,
	onRetry,
	children,
}: {
	page: AiPage;
	title: string;
	/** Re-reads the page's own data when the person presses Retry. */
	onRetry: () => void;
	children: (view: { interactive: boolean; gate: AiGate }) => ReactNode;
}) {
	const { gate, retry } = useAiGate(page);
	const view = aiPageView(page, gate);
	const notice = aiNotice(page, gate);
	const width = PAGE_WIDTH_CLASS[PAGE_REGISTRY[page].width];
	if (!view.content) {
		return (
			<div className={`mx-auto ${width} space-y-4 p-4 md:p-6`}>
				<header className="flex items-center gap-2">
					<PageHeading page={page} className="text-xl font-semibold">
						{title}
					</PageHeading>
					<LabsBadge />
				</header>
				{notice ? (
					<AiNoticeCard notice={notice} onRetry={() => retry(onRetry)} />
				) : (
					<output aria-label="Checking whether AI is on" className="block">
						<SkeletonCardList count={2} lines={3} />
					</output>
				)}
			</div>
		);
	}
	return (
		<>
			{view.banner && notice && (
				<div className={`mx-auto ${width} px-4 pt-4 md:px-6`}>
					<AiNoticeCard notice={notice} onRetry={() => retry(onRetry)} compact />
				</div>
			)}
			{children({ interactive: view.interactive, gate })}
		</>
	);
}
