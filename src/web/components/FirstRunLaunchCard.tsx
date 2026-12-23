import { useEffect, useState } from "react";
import { firstRunLaunchOffer } from "../../shared/quick-launch.js";
import { api } from "../lib/api.js";
import { PRIMARY_BUTTON } from "./DialogParts.js";
import { NewSessionDialog } from "./NewSessionDialog.js";

/**
 * Above the first-run steps: once a host is connected, a session can be started on it right away.
 * Hidden while the host list loads and when it can't be read, so a failure never offers an action.
 */
export function FirstRunLaunchCard({ fallbackFocusId }: { fallbackFocusId?: string }) {
	const [offer, setOffer] = useState(false);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		let cancelled = false;
		api
			.getSupervisors({ background: true })
			.then((res) => {
				if (!cancelled) setOffer(firstRunLaunchOffer(res));
			})
			.catch((error) => {
				if (!cancelled) setOffer(firstRunLaunchOffer({ error }));
			});
		return () => {
			cancelled = true;
		};
	}, []);

	if (!offer) return null;
	return (
		<section className="mb-4 rounded-lg border border-border bg-card p-4">
			<h2 className="text-base font-semibold text-foreground">Start a session</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				A host is connected. You can start a session on it now, or set up hooks below to watch the
				agents you already run.
			</p>
			<button type="button" className={`${PRIMARY_BUTTON} mt-3`} onClick={() => setOpen(true)}>
				New session
			</button>
			{open && (
				<NewSessionDialog onClose={() => setOpen(false)} fallbackFocusId={fallbackFocusId} />
			)}
		</section>
	);
}
