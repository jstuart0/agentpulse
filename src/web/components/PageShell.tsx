import type { ReactNode } from "react";
import { PAGE_REGISTRY, PAGE_WIDTH_CLASS, type PageKey } from "../lib/page-registry.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { PageHeading } from "./PageHeading.js";

/** The container a page had before the Current layout: one div, or an outer and an inner one. */
export interface ClassicFrame {
	outer: string;
	inner?: string;
}

/**
 * One page container and one header block (audit M5). Current draws the registry's width, then H1, subtitle and
 * the primary action on the right. Classic draws exactly the frame and header the page always had, so its markup
 * doesn't move.
 * One of the few files that read the layout (`ui-variant-guard.test.ts`).
 */
export function PageShell({
	page,
	classic,
	classicTree,
	classicHeader,
	subtitle,
	action,
	badge,
	headingId,
	stack = true,
	noHeader = false,
	after,
	children,
}: {
	page: PageKey;
	classic?: ClassicFrame;
	/**
	 * The whole Classic tree, for a page whose generated ids follow tree position (Settings): a frame component
	 * around its children would move them. The page builds it from the same content nodes it passes as `children`.
	 */
	classicTree?: ReactNode;
	classicHeader?: ReactNode;
	subtitle?: ReactNode;
	action?: ReactNode;
	badge?: ReactNode;
	headingId?: string;
	stack?: boolean;
	/** The dashboard keeps its own header block (scope controls, focus target); the shell draws only its container. */
	noHeader?: boolean;
	/** Dialogs and overlays: after the page's frame in Classic (where they always were), at its end in Current. */
	after?: ReactNode;
	children: ReactNode;
}) {
	const current = useUiVariantStore((s) => s.variant) !== "classic";
	if (!current) {
		if (classicTree !== undefined || !classic) return <>{classicTree}</>;
		const inside = (
			<>
				{classicHeader}
				{children}
			</>
		);
		return (
			<div className={classic.outer}>
				{classic.inner ? <div className={classic.inner}>{inside}</div> : inside}
				{after}
			</div>
		);
	}
	return (
		<div
			className={`mx-auto ${PAGE_WIDTH_CLASS[PAGE_REGISTRY[page].width]} p-3 md:p-6${stack ? " space-y-4" : ""}`}
		>
			{!noHeader && (
				<header className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<PageHeading
								page={page}
								id={headingId}
								className="text-xl md:text-2xl font-bold text-foreground"
							>
								{PAGE_REGISTRY[page].heading}
							</PageHeading>
							{badge}
						</div>
						{subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
					</div>
					{action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
				</header>
			)}
			{children}
			{after}
		</div>
	);
}
