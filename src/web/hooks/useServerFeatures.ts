import { useEffect, useState } from "react";
import { api } from "../lib/api.js";

type Capabilities = Awaited<ReturnType<typeof api.getCapabilities>>;

/** The server's capabilities, read once per page load and shared by whoever asks. */
let pending: Promise<Capabilities | null> | null = null;

function loadCapabilities(): Promise<Capabilities | null> {
	pending ??= api.getCapabilities().catch(() => {
		// A failed read is not remembered: the next reader asks again.
		pending = null;
		return null;
	});
	return pending;
}

function featuresOf(answer: Capabilities | null): ReadonlySet<string> | null {
	if (answer === null) return null;
	return new Set(
		Object.entries(answer.features ?? {})
			.filter(([, on]) => on === true)
			.map(([name]) => name),
	);
}

/** The server's `/capabilities` answer, or null until it is known (or if it can't be read). */
export function useCapabilities(): Capabilities | null {
	const [caps, setCaps] = useState<Capabilities | null>(null);
	useEffect(() => {
		let live = true;
		void loadCapabilities().then((next) => {
			if (live) setCaps(next);
		});
		return () => {
			live = false;
		};
	}, []);
	return caps;
}

/**
 * The features this server advertises on `/capabilities`, or null until they are known (or if they can't be
 * read). A control that depends on one is hidden until it is on: an older server never shows an option it
 * would refuse.
 */
export function useServerFeatures(): ReadonlySet<string> | null {
	return featuresOf(useCapabilities());
}
