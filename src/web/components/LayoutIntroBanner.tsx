import { writeIntroSeen } from "../lib/layoutIntro.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { useLayoutSwitch } from "./LayoutSwitch.js";

/** Exactly what the strip says (UI usability campaign, phase 3); the tests hold it. */
export const LAYOUT_INTRO_TEXT =
	"Session pages now have one tab bar, and the dashboard is shorter.";
export const LAYOUT_INTRO_SETTINGS_TEXT = "You can switch any time in Settings → Appearance.";

const BUTTON =
	"min-h-11 md:min-h-8 rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Shown once to people who were already using AgentPulse when the default layout changed to Current (the store's
 * `introPending`, decided by the boot work). An inline strip, not an alert: nothing interrupts what the person is
 * doing. Loaded on demand, so the entry chunk carries only the slot. One of the few files that read the layout
 * (`ui-variant-guard.test.ts`).
 */
export function LayoutIntroBanner() {
	const { apply } = useLayoutSwitch();

	function finish() {
		const viewer = useUiVariantStore.getState().viewer;
		if (viewer !== null) writeIntroSeen(globalThis.localStorage ?? null, viewer);
		useUiVariantStore.setState({ introPending: false });
		// The buttons are about to leave the page: keep focus in the page, not on the document.
		requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus());
	}

	return (
		<section
			aria-label="Layout change"
			className="flex flex-col gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs text-foreground md:flex-row md:flex-wrap md:items-center md:gap-x-3 md:px-6"
		>
			<p className="min-w-0">{LAYOUT_INTRO_TEXT}</p>
			<div className="flex flex-wrap gap-2">
				<button
					type="button"
					className={BUTTON}
					onClick={() => {
						apply("classic", true);
						finish();
					}}
				>
					Use classic layout
				</button>
				<button type="button" className={BUTTON} onClick={finish}>
					Keep this layout
				</button>
			</div>
			<p className="min-w-0 text-muted-foreground">{LAYOUT_INTRO_SETTINGS_TEXT}</p>
		</section>
	);
}
