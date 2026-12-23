import { Suspense, lazy } from "react";

// The dialog, its hook and the quick-launch rules load when it opens, not with the dashboard.
const NewSessionDialog = lazy(() =>
	import("./NewSessionDialog.js").then((m) => ({ default: m.NewSessionDialog })),
);

export function LazyNewSessionDialog(props: { onClose: () => void; fallbackFocusId?: string }) {
	return (
		<Suspense fallback={null}>
			<NewSessionDialog {...props} />
		</Suspense>
	);
}

/** The line shown when a launch from before a reload may not have started. */
export function PendingLaunchReminder({
	onReview,
	className,
}: {
	onReview: () => void;
	className: string;
}) {
	return (
		<p className={`${className} text-sm text-amber-800 dark:text-amber-300`}>
			A launch may not have finished starting.{" "}
			<button type="button" className="min-h-[44px] underline md:min-h-0" onClick={onReview}>
				Review it
			</button>
		</p>
	);
}
