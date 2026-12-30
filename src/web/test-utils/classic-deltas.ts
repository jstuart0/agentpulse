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

/** A whole line of the golden (the `readable()` form puts one element start per line), with its newline. */
function dropLines(golden: string, pattern: RegExp): string {
	return golden
		.split("\n")
		.filter((line) => !pattern.test(line))
		.join("\n");
}

const WORKING_PILL =
	/^<span class="rounded-full px-1\.5 py-0\.5 text-\[10px\] [^"]*">Working<\/span>$/;

/** H2: the Activity tab no longer spells "Working"; the operational badge is the one place a state is said. */
const activityPillDeltas = [
	"session-activity-header",
	"session-changes-header",
	"session-instructions-header",
	"session-notes-header",
	"session-overview-header",
].map(
	(golden): ClassicDelta => ({
		id: `H2-activity-pill:${golden}`,
		golden,
		reason:
			"H2: the Activity tab's raw-isWorking 'Working' pill is removed; the status badge says the state once.",
		apply: (text) => dropLines(text, WORKING_PILL),
	}),
);

const MOBILE_ACTIONS_BLOCK =
	/<div class="flex md:hidden items-center gap-0\.5">\n[\s\S]*?\n<\/div>\n/g;

const CARD_MENU_BUTTON_CLASS =
	"md:hidden flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function cardMenuButton(name: string, sessionId: string): string {
	return [
		`<button type="button" aria-label="More actions for ${name}" aria-expanded="false" aria-controls="card-menu-${sessionId}" title="More actions" class="${CARD_MENU_BUTTON_CLASS}">`,
		'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-ellipsis h-4 w-4" aria-hidden="true">',
		'<circle cx="12" cy="12" r="1">',
		"</circle>",
		'<circle cx="19" cy="12" r="1">',
		"</circle>",
		'<circle cx="5" cy="12" r="1">',
		"</circle>",
		"</svg>",
		"</button>",
		"",
	].join("\n");
}

/** The golden sessions that show a card menu, in the order the grid draws them. */
const GRID_MENU_CARDS: Array<[string, string]> = [
	["quiet-harbor", "s-waiting"],
	["broken-compass", "s-failed"],
	["swift-falcon", "s-working"],
	["amber-lantern", "s-codex"],
];

export const ALLOWED_CLASSIC_DELTAS: readonly ClassicDelta[] = [
	...activityPillDeltas,
	{
		id: "Low-card-menu",
		golden: "dashboard-grid",
		reason:
			"Low batch: the four mobile icon buttons (no names, three of them unlabelled) become one labelled '...' menu button that opens a row of named actions.",
		apply: (text) => {
			let i = 0;
			return text.replace(MOBILE_ACTIONS_BLOCK, () => {
				const [name, id] = GRID_MENU_CARDS[i++] ?? ["", ""];
				return cardMenuButton(name, id);
			});
		},
	},
	{
		id: "Low-filter-label",
		golden: "dashboard",
		reason:
			"Low batch: the list filter says 'Filter sessions' (it filters the loaded list, it is not the Search page) and has an accessible name.",
		apply: (text) =>
			text.replace(
				'<input type="text" placeholder="Search sessions..."',
				'<input type="text" aria-label="Filter sessions" placeholder="Filter sessions..."',
			),
	},
	{
		id: "Low-cmd-label",
		golden: "shell",
		reason: "Low batch: the mobile bar's meaningless 'CMD' tag is removed.",
		apply: (text) =>
			dropLines(
				text,
				/^<span class="text-\[9px\] font-mono text-primary\/60 bg-primary\/8 px-1 py-0\.5 rounded">CMD<\/span>$/,
			),
	},
	{
		id: "Low-connection-dot",
		golden: "shell",
		reason:
			"Low batch: the connection dot is named ('Reconnecting to live updates') instead of hidden from assistive tech.",
		apply: (text) =>
			text.replace(
				'<span class="ml-auto w-1.5 h-1.5 rounded-full flex-shrink-0 bg-amber-400 ws-reconnect-pulse" aria-hidden="true">',
				'<span role="img" aria-label="Reconnecting to live updates" title="Reconnecting to live updates" class="ml-auto w-1.5 h-1.5 rounded-full flex-shrink-0 bg-amber-400 ws-reconnect-pulse">',
			),
	},
	{
		id: "L5-connection-text",
		golden: "shell",
		reason:
			"UI usability review L-5: below md the mobile bar says 'Reconnecting' in words beside the dot whenever live updates are not on (the dot alone was colour and a tooltip); the dot keeps its accessible name.",
		apply: (text) =>
			text.replace(
				'<span role="img" aria-label="Reconnecting to live updates" title="Reconnecting to live updates" class="ml-auto w-1.5 h-1.5 rounded-full flex-shrink-0 bg-amber-400 ws-reconnect-pulse">\n</span>\n',
				[
					'<span class="ml-auto flex items-center gap-1.5">',
					'<span aria-hidden="true" class="text-[11px] text-muted-foreground">Reconnecting</span>',
					'<span role="img" aria-label="Reconnecting to live updates" title="Reconnecting to live updates" class="w-1.5 h-1.5 rounded-full flex-shrink-0 bg-amber-400 ws-reconnect-pulse">',
					"</span>",
					"</span>",
					"",
				].join("\n"),
			),
	},
	{
		id: "H4-no-sessions-nav-item",
		golden: "shell",
		reason:
			"H4: /sessions was the dashboard under a second name; the Sessions nav item is removed and the route redirects to /.",
		apply: (text) =>
			text.replace(
				/<a class="[^"]*" href="\/sessions" data-discover="true">\n<svg[^\n]*\n<path[^\n]*\n<\/path>\n<\/svg>\n<span class="flex-1">Sessions<\/span>\n<\/a>\n/,
				"",
			),
	},
];
