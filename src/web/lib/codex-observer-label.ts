/**
 * What a host's Codex rollout observer reports, in words (AGEN-163, D18). The mode is fixed when the
 * supervisor starts, so every label says so. A host that advertises none of the three features is an older
 * supervisor: it is not said to be off, because it ran the full observer.
 */
const AS_OF = "(as of this supervisor's start)";

export function codexObserverLabel(features: readonly string[]): string | null {
	const native = features.includes("codex_native_hooks_seen")
		? " Codex's own hooks were also found on this machine; they report full content."
		: "";
	if (features.includes("codex_observer_structural")) {
		return `Codex observer: structural, only enrolled threads, no text or directories ${AS_OF}.${native}`;
	}
	if (features.includes("codex_observer_off")) {
		return `Codex observer: off ${AS_OF}.${native}`;
	}
	if (features.includes("codex_observer_full")) {
		return `Codex observer: full content ${AS_OF}.${native}`;
	}
	return null;
}
