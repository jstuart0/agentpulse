import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { cn } from "../lib/utils.js";

/**
 * The one tab list in the app (UI usability campaign, M4): the only place `role="tablist"` is written
 * (`tabs-guard.test.ts`). It has the whole pattern: one tab stop (the selected tab), arrows, Home and End move
 * and select, focus moves on when the focused tab disappears, each tab names its panel (`aria-controls`) and
 * each panel names its tab (`tabPanelProps`). It never reads the layout: the caller passes the look.
 */
export interface TabSpec {
	id: string;
	content: ReactNode;
	/** The accessible name, when the visible text isn't all of it (a badge). */
	ariaLabel?: string;
	title?: string;
}

/** A touch target of 44px below md and 32px above, by class (`tab-target.test.ts` reads these). */
export const TAB_TARGET_CLASS = "min-h-11 min-w-11 md:min-h-8 md:min-w-8";

export const tabDomId = (prefix: string, id: string) => `${prefix}-tab-${id}`;
export const panelDomId = (prefix: string, id: string) => `${prefix}-panel-${id}`;

/** The attributes of the panel a tab controls. */
export function tabPanelProps(prefix: string, id: string) {
	return {
		role: "tabpanel" as const,
		id: panelDomId(prefix, id),
		"aria-labelledby": tabDomId(prefix, id),
	};
}

/** The tab an arrow, Home or End moves to (arrows wrap), or null for any other key. */
export function nextTabId(ids: readonly string[], current: string, key: string): string | null {
	const at = ids.indexOf(current);
	if (key === "Home") return ids[0] ?? null;
	if (key === "End") return ids[ids.length - 1] ?? null;
	if (at < 0) return null;
	if (key === "ArrowRight") return ids[(at + 1) % ids.length] ?? null;
	if (key === "ArrowLeft") return ids[(at - 1 + ids.length) % ids.length] ?? null;
	return null;
}

/**
 * Where focus goes when the tab that held it is no longer in the list: the selected tab, else the neighbour
 * that took its place, else the first. Null when the focused tab is still there (or nothing was focused).
 */
export function focusAfterRemoval(
	previous: readonly string[],
	next: readonly string[],
	focused: string | null,
	active: string | null,
): string | null {
	if (focused === null || next.includes(focused)) return null;
	if (active !== null && next.includes(active)) return active;
	const at = previous.indexOf(focused);
	for (let i = at + 1; i < previous.length; i++) {
		const id = previous[i] as string;
		if (next.includes(id)) return id;
	}
	for (let i = at - 1; i >= 0; i--) {
		const id = previous[i] as string;
		if (next.includes(id)) return id;
	}
	return next[0] ?? null;
}

export function Tabs({
	idPrefix,
	label,
	tabs,
	active,
	onSelect,
	className,
	tabClassName,
}: {
	idPrefix: string;
	label: string;
	tabs: readonly TabSpec[];
	/** The selected tab; null while it isn't known yet (the first tab is then the one tab stop). */
	active: string | null;
	onSelect: (id: string) => void;
	className?: string;
	tabClassName: (selected: boolean) => string;
}) {
	const buttons = useRef(new Map<string, HTMLButtonElement>());
	const focused = useRef<string | null>(null);
	const previousIds = useRef<readonly string[]>([]);
	const ids = tabs.map((t) => t.id);
	const idsKey = ids.join("\u0000");

	// A tab that held focus and is gone: focus would fall to the page, so it moves to a tab that is here.
	// biome-ignore lint/correctness/useExhaustiveDependencies: idsKey stands for ids
	useEffect(() => {
		const target = focusAfterRemoval(previousIds.current, ids, focused.current, active);
		previousIds.current = ids;
		if (target === null) return;
		const doc = buttons.current.get(target)?.ownerDocument;
		if (doc?.activeElement && doc.activeElement !== doc.body) return;
		focused.current = target;
		buttons.current.get(target)?.focus();
	}, [idsKey, active]);

	// On a narrow screen the strip scrolls sideways: the tab showing is brought into view.
	useEffect(() => {
		if (active !== null)
			buttons.current.get(active)?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
	}, [active]);

	const onKeyDown = (e: KeyboardEvent) => {
		const from = (e.target as HTMLElement).closest<HTMLElement>("[data-tab-id]")?.dataset.tabId;
		if (!from) return;
		const next = nextTabId(ids, from, e.key);
		if (next === null) return;
		e.preventDefault();
		if (next !== from) onSelect(next);
		buttons.current.get(next)?.focus();
	};

	const stop = active !== null && ids.includes(active) ? active : ids[0];
	return (
		<div role="tablist" aria-label={label} className={className} onKeyDown={onKeyDown}>
			{tabs.map((t) => (
				<button
					key={t.id}
					ref={(el) => {
						if (el) buttons.current.set(t.id, el);
						else buttons.current.delete(t.id);
					}}
					type="button"
					role="tab"
					id={tabDomId(idPrefix, t.id)}
					data-tab-id={t.id}
					aria-selected={active === t.id}
					aria-controls={panelDomId(idPrefix, t.id)}
					aria-label={t.ariaLabel}
					title={t.title}
					tabIndex={t.id === stop ? 0 : -1}
					onFocus={() => {
						focused.current = t.id;
					}}
					onBlur={(e) => {
						// Focus moved to something else: forget it. A removed tab reports no target, and is remembered.
						if (e.relatedTarget) focused.current = null;
					}}
					onClick={() => onSelect(t.id)}
					className={cn(TAB_TARGET_CLASS, tabClassName(active === t.id))}
				>
					{t.content}
				</button>
			))}
		</div>
	);
}
