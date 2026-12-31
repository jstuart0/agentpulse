/**
 * Imported FIRST in main.tsx. Records, synchronously at module load and before anything else on the page can
 * write, whether this browser already held an AgentPulse preference (`agentpulse.*`), not counting the theme
 * (`agentpulse-theme`: every first load writes it, and its hyphen keeps it out of `agentpulse.`) and the layout
 * rollout's own keys. The layout cohort marker is written later, once the viewer is known, from this snapshot.
 *
 * `null` means storage could not be read (private mode, disabled): no marker is written and the viewer is fresh.
 *
 * The rule is spelled out here and not imported from `ui-variant.ts` so the entry chunk stays small; a test holds
 * the two equal.
 */
const ROLLOUT =
	/^agentpulse\.(uiVariant|layoutCohort|layoutIntroSeen|layoutReportedAt|layoutNav)\./;

export function isPreexistingKey(key: string): boolean {
	return key.startsWith("agentpulse.") && !ROLLOUT.test(key);
}

function takeSnapshot(): boolean | null {
	try {
		const storage = globalThis.localStorage;
		if (!storage) return null;
		for (let i = 0; i < storage.length; i++) {
			const key = storage.key(i);
			if (key !== null && isPreexistingKey(key)) return true;
		}
		return false;
	} catch {
		return null;
	}
}

export const hadPreexistingPreferences: boolean | null = takeSnapshot();
