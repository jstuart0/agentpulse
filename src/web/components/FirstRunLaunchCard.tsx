import { Suspense, lazy } from "react";

// The card reads the host list and holds the launch offer: it loads with the first-run screen, not the dashboard.
const Offer = lazy(() =>
	import("./FirstRunLaunchOffer.js").then((m) => ({ default: m.FirstRunLaunchOffer })),
);

/** Above the first-run steps: once a host is connected, a session can be started on it right away. */
export function FirstRunLaunchCard({ fallbackFocusId }: { fallbackFocusId?: string }) {
	return (
		<Suspense fallback={null}>
			<Offer fallbackFocusId={fallbackFocusId} />
		</Suspense>
	);
}
