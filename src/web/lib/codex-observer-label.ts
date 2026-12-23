/**
 * What a host's Codex rollout observer reports, in words (AGEN-163, D18). The mode is fixed when the
 * supervisor starts, so every label ends by saying so. A host that advertises none of the three features is an
 * older supervisor: no label, because it ran the full observer and "off" would be wrong.
 */
export const CODEX_OBSERVER_LABEL_SUFFIX = "(as of this supervisor's start)";

export const CODEX_OBSERVER_LABEL_FULL = `Codex observer: full content ${CODEX_OBSERVER_LABEL_SUFFIX}`;
export const CODEX_OBSERVER_LABEL_OFF = `Codex observer: off ${CODEX_OBSERVER_LABEL_SUFFIX}`;
export const CODEX_OBSERVER_LABEL_STRUCTURAL = `Codex observer: event names and ids only, for enrolled threads. Native Codex hooks are a separate channel. ${CODEX_OBSERVER_LABEL_SUFFIX}`;
export const CODEX_OBSERVER_LABEL_STRUCTURAL_WITH_NATIVE = `Codex observer: event names and ids only, for enrolled threads. Native Codex hooks are a separate channel. Native Codex hooks are installed on this machine and report full content. ${CODEX_OBSERVER_LABEL_SUFFIX}`;

export function codexObserverLabel(features: readonly string[]): string | null {
	if (features.includes("codex_observer_structural")) {
		return features.includes("codex_native_hooks_seen")
			? CODEX_OBSERVER_LABEL_STRUCTURAL_WITH_NATIVE
			: CODEX_OBSERVER_LABEL_STRUCTURAL;
	}
	if (features.includes("codex_observer_off")) return CODEX_OBSERVER_LABEL_OFF;
	if (features.includes("codex_observer_full")) return CODEX_OBSERVER_LABEL_FULL;
	return null;
}
