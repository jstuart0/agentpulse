import { Suspense, lazy } from "react";

/** The layout switch loads on demand, so the entry chunk carries only this wrapper. */
const Panel = lazy(() =>
	import("./LayoutSwitch.js").then((m) => ({ default: m.LayoutSwitchPanel })),
);
const DrawerButton = lazy(() =>
	import("./LayoutSwitch.js").then((m) => ({ default: m.LayoutSwitchDrawerButton })),
);

const Intro = lazy(() =>
	import("./LayoutIntroBanner.js").then((m) => ({ default: m.LayoutIntroBanner })),
);

/** The one-time "the default layout changed" strip; the caller decides when it is due. */
export function LayoutIntroSlot() {
	return (
		<Suspense fallback={null}>
			<Intro />
		</Suspense>
	);
}

export function LayoutSwitchPanelSlot() {
	return (
		<Suspense fallback={null}>
			<Panel />
		</Suspense>
	);
}

export function LayoutSwitchDrawerSlot({ onDone }: { onDone?: () => void }) {
	return (
		<Suspense fallback={null}>
			<DrawerButton onDone={onDone} />
		</Suspense>
	);
}
