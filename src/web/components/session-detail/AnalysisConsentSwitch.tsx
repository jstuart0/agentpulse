import { Suspense, lazy } from "react";
import type { Session } from "../../../shared/types.js";
import type { ConsentToggleVariant } from "./AnalysisConsentToggle.js";

const Toggle = lazy(() =>
	import("./AnalysisConsentToggle.js").then((m) => ({ default: m.AnalysisConsentToggle })),
);

/**
 * The analysis consent switch, loaded on demand: the session page's own chunk carries none of it, and the switch
 * (its copy, requests and confirmation) arrives after the page, in a place that reserves no room for it.
 */
export function AnalysisConsentSwitch(props: { session: Session; variant?: ConsentToggleVariant }) {
	return (
		<Suspense fallback={null}>
			<Toggle {...props} />
		</Suspense>
	);
}
