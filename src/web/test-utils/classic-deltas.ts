/**
 * The only changes a later phase may make to the Classic layout's golden markup (UI usability campaign).
 *
 * The goldens in `goldens/` are the Phase 0 baseline and are never rewritten to absorb a change. A phase
 * that deliberately changes Classic (a both-layout fix such as H2, H5, M3 copy, M4 ARIA, M6, M7, the Low
 * batch or the "All 8 vs Total 9" count) adds an entry here that turns the baseline text into the text it
 * now expects, and names the plan item that allows it. A change with no entry fails the golden test.
 */
export interface ClassicDelta {
	/** Unique, and the plan item that allows it ("H2", "M4", "phase0-appearance-switch"). */
	id: string;
	/** Which golden it applies to (the name in `goldens/<name>.html`). */
	golden: string;
	/** One line: what changes and why Classic is allowed to change. */
	reason: string;
	/** Baseline text in, expected text out. It must change the text; the registry test fails a no-op or an unused delta. */
	apply: (golden: string) => string;
}

/** The baseline with every delta registered for `golden` applied, in order. */
export function expectedClassicMarkup(golden: string, baseline: string): string {
	let text = baseline;
	for (const delta of ALLOWED_CLASSIC_DELTAS) {
		if (delta.golden !== golden) continue;
		const next = delta.apply(text);
		if (next === text)
			throw new Error(`classic delta "${delta.id}" changed nothing in "${golden}"`);
		text = next;
	}
	return text;
}

export const ALLOWED_CLASSIC_DELTAS: readonly ClassicDelta[] = [];
