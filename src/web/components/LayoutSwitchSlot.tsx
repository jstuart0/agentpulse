import { Suspense, lazy } from "react";

/** The layout switch loads on demand, so the entry chunk carries only this wrapper. */
const Panel = lazy(() =>
	import("./LayoutSwitch.js").then((m) => ({ default: m.LayoutSwitchPanel })),
);
const DrawerButton = lazy(() =>
	import("./LayoutSwitch.js").then((m) => ({ default: m.LayoutSwitchDrawerButton })),
);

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
