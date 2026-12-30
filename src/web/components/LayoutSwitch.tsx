import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useViewerIsAdmin } from "../hooks/useOwnershipUi.js";
import { request } from "../lib/api.js";
import { reportLayoutSwitch, storedSessionList } from "../lib/layout-report.js";
import { type UiVariant, guardedLocalStorage } from "../lib/ui-variant.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { useUserStore } from "../stores/user-store.js";

// Current-only setting, loaded with the Current layout's own row chunk.
const PinnedRowToggle = lazy(() =>
	import("./current/OpenSessionsRow.js").then((m) => ({ default: m.PinnedRowToggle })),
);

const SessionListModeToggle = lazy(() =>
	import("./current/session-tree/SessionListModeToggle.js").then((m) => ({
		default: m.SessionListModeToggle,
	})),
);

/**
 * The layout switch (UI usability campaign). Loaded on demand (`LayoutSwitchSlot`), so the entry chunk doesn't
 * carry it. Switching stores the choice per viewer, reports it, and offers Undo; it changes no route, draft,
 * filter or focus because nothing remounts. Only the files in `ui-variant-guard.test.ts`'s allowlist read the layout.
 */
/** Wording the viewer sees: "Classic layout" and "Current layout" (the wire value is `classic` / `current`). */
const VARIANT_LABEL: Record<UiVariant, string> = {
	classic: "Classic layout",
	current: "Current layout",
};

/** Said where the switch is offered. Classic is kept for now; removal is announced before it happens. */
const CLASSIC_REMOVAL_POLICY =
	"Classic stays available as a choice for now. If it is ever removed, this page will say so well ahead of time.";

/** The control a person pressed: the one to return focus to, since a toast's Undo or the closing drawer takes it away. */
function pressedControl(): HTMLElement | null {
	const el = document.activeElement;
	return el instanceof HTMLElement && el !== document.body ? el : null;
}

/** After the switch has rendered: back to the pressed control if it is still there, else to `fallback`, else the page heading. */
function restoreFocus(origin: HTMLElement | null, fallback?: () => HTMLElement | null): void {
	requestAnimationFrame(() => {
		const target =
			origin?.isConnected === true
				? origin
				: (fallback?.() ?? document.querySelector<HTMLElement>("main h1"));
		target?.focus({ preventScroll: true });
	});
}

/** The phone drawer's button for the menu that opened it. */
const drawerTrigger = () =>
	document.querySelector<HTMLElement>('button[aria-controls="primary-navigation"]');

export function useLayoutSwitch() {
	const variant = useUiVariantStore((s) => s.variant);
	const choose = useUiVariantStore((s) => s.choose);
	const other: UiVariant = variant === "classic" ? "current" : "classic";

	const apply = useCallback(
		(
			next: UiVariant,
			undoable: boolean,
			focus: { origin: HTMLElement | null; fallback?: () => HTMLElement | null } = {
				origin: pressedControl(),
			},
		) => {
			const previous = useUiVariantStore.getState().variant;
			if (next === previous) return;
			const stored = choose(next);
			const viewer = useUiVariantStore.getState().viewer;
			if (viewer !== null) {
				const storage = guardedLocalStorage();
				reportLayoutSwitch(
					storage,
					viewer,
					next,
					Date.now(),
					next === "current"
						? storedSessionList(storage, useUserStore.getState().userId)
						: undefined,
				);
			}
			toast(
				stored
					? `Switched to the ${VARIANT_LABEL[next]}.`
					: `Switched to the ${VARIANT_LABEL[next]} until you reload; this browser wouldn't save it.`,
				undoable
					? {
							action: { label: "Undo", onClick: () => apply(previous, false, focus) },
							duration: 8000,
						}
					: undefined,
			);
			restoreFocus(focus.origin, focus.fallback);
		},
		[choose],
	);
	return { variant, other, apply };
}

/** Settings > Appearance: both layouts, the one in use marked, and the removal policy. */
export function LayoutSwitchPanel() {
	const { variant, apply } = useLayoutSwitch();
	return (
		<div className="mt-4 border-t border-border pt-4" data-testid="layout-switch">
			<p className="text-sm text-foreground">Layout</p>
			<p className="text-xs text-muted-foreground mb-3">{CLASSIC_REMOVAL_POLICY}</p>
			<fieldset className="flex gap-2 border-0 p-0 m-0">
				<legend className="sr-only">Layout</legend>
				{(["current", "classic"] as const).map((option) => (
					<button
						key={option}
						type="button"
						aria-pressed={variant === option}
						onClick={() => apply(option, true)}
						className={`min-h-11 rounded-md border px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring ${
							variant === option
								? "border-primary bg-primary/10 text-foreground"
								: "border-border text-muted-foreground hover:text-foreground"
						}`}
					>
						{VARIANT_LABEL[option]}
						{variant === option ? " (in use)" : ""}
					</button>
				))}
			</fieldset>
			{variant === "current" && (
				<Suspense fallback={null}>
					<PinnedRowToggle />
					<SessionListModeToggle />
				</Suspense>
			)}
			<LayoutUseCounts />
		</div>
	);
}

/** Admins see how many people use each layout, or that it isn't collected. Never an id. */
function LayoutUseCounts() {
	const isAdmin = useViewerIsAdmin();
	const [line, setLine] = useState<string | null>(null);
	useEffect(() => {
		if (!isAdmin) return;
		let cancelled = false;
		request<{
			telemetry: {
				enabled: boolean;
				uiLayouts: {
					current: number;
					classic: number;
					switched_to_classic: number;
					list_status?: number;
					list_tree?: number;
					window_days: number;
				} | null;
			};
		}>("/telemetry/status")
			.then(({ telemetry }) => {
				if (cancelled) return;
				const counts = telemetry.uiLayouts;
				setLine(
					!telemetry.enabled
						? "Layout use: not collected (telemetry is off)."
						: counts
							? `Layout use, last ${counts.window_days} days: ${counts.current} on Current, ${counts.classic} on Classic, ${counts.switched_to_classic} switched to Classic.${
									counts.list_status === undefined
										? ""
										: ` Session list on Current: ${counts.list_status} by status, ${counts.list_tree ?? 0} project tree.`
								}`
							: "Layout use: no reports yet.",
				);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [isAdmin]);
	return line ? <p className="mt-3 text-xs text-muted-foreground">{line}</p> : null;
}

/** The mobile drawer's switch: one button naming the layout it would switch to. */
export function LayoutSwitchDrawerButton({ onDone }: { onDone?: () => void }) {
	const { other, apply } = useLayoutSwitch();
	return (
		<button
			type="button"
			onClick={() => {
				apply(other, true, { origin: null, fallback: drawerTrigger });
				onDone?.();
			}}
			className="flex w-full min-h-11 items-center rounded-md px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
		>
			Switch to {VARIANT_LABEL[other]}
		</button>
	);
}
