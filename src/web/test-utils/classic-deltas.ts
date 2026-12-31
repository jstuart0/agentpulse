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

const WORKSPACE_TAB_BUTTON =
	/<button type="button" id="workspace-tab-(\w+)"( aria-current="page")? class="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-md px-2\.5 py-1\.5 text-\[11px\] font-medium transition-colors md:min-h-0 ([^"]*)">/g;

/** M4: the section tabs become a real tablist (the shared Tabs primitive): roles, selection, panel link, roving tabindex, 44/32px targets. */
function sectionTabsAsTablist(text: string): string {
	return text
		.replace(
			'<nav aria-label="Session sections" class=',
			'<div role="tablist" aria-label="Session sections" class=',
		)
		.replace(WORKSPACE_TAB_BUTTON, (_m, id: string, current: string | undefined, rest: string) => {
			const selected = current !== undefined;
			return `<button type="button" role="tab" id="workspace-tab-${id}" data-tab-id="${id}" aria-selected="${selected}" aria-controls="workspace-panel-${id}" tabindex="${selected ? 0 : -1}" class="min-h-11 min-w-11 md:min-h-8 md:min-w-8 inline-flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors ${rest}">`;
		})
		.replace(/<\/nav>/, "</div>");
}

const sectionTabDeltas = [
	"session-activity-header",
	"session-changes-header",
	"session-instructions-header",
	"session-notes-header",
	"session-overview-header",
].map(
	(golden): ClassicDelta => ({
		id: `M4-section-tablist:${golden}`,
		golden,
		reason:
			"M4: the section tabs were buttons marked aria-current inside a nav; they are now a tablist with selection, panel link, roving focus and 44px (32px from md) targets.",
		apply: sectionTabsAsTablist,
	}),
);

/** Review finding 3: the session overflow menu is a disclosure, not an ARIA menu (no menu keyboard behind it). */
const overflowDisclosureDeltas = [
	"session-activity-header",
	"session-changes-header",
	"session-instructions-header",
	"session-notes-header",
	"session-overview-header",
].map(
	(golden): ClassicDelta => ({
		id: `P2R3-overflow-disclosure:${golden}`,
		golden,
		reason:
			"Phase 2 review finding 3: the 'More actions' button no longer claims aria-haspopup=\"menu\" (it has no menu keyboard); it is a disclosure (aria-expanded, aria-controls once open) with plain buttons, which also return focus to the button. Both layouts share the component.",
		apply: (text) =>
			text.replace(' aria-haspopup="menu" aria-expanded="false"', ' aria-expanded="false"'),
	}),
);

const DASHBOARD_TAB =
	/<button type="button"( title="[^"]*")? class="shrink-0 px-3 py-1\.5 text-xs font-medium rounded-md transition-colors ([^"]*)">(Active|Completed|Archived|All)<\/button>/g;

/** The shell golden's two open sessions: title to session id. */
const SHELL_SESSION_IDS: Record<string, string> = {
	"swift-falcon": "s-working",
	"amber-lantern": "s-codex",
};

const SHELL_STRIP_ITEM =
	/<div role="tab" aria-selected="false" tabindex="0" title="([^"]+)" (style="[^"]*") class="group relative flex items-center gap-2 pl-3 pr-1\.5 py-2 flex-shrink-0 cursor-pointer transition-colors border-r border-border\/60 focus:outline-none focus:ring-1 focus:ring-primary\/50 ([^"]*)">\n(<span class="absolute left-0 top-0 bottom-0 w-\[3px\][^\n]*\n<\/span>\n<span aria-hidden="true" class="absolute left-0 right-0 bottom-0 h-\[2px\][^\n]*\n<\/span>\n)<span class="text-xs font-mono max-w-\[9rem\] md:max-w-\[11rem\] truncate ">([^<]+)<\/span>\n<button type="button" aria-label="([^"]+)" class="rounded p-0\.5 ([^"]*)">/g;

export const ALLOWED_CLASSIC_DELTAS: readonly ClassicDelta[] = [
	...activityPillDeltas,
	...sectionTabDeltas,
	...overflowDisclosureDeltas,
	{
		id: "M4-dashboard-tablist",
		golden: "dashboard",
		reason:
			"M4: the Active/Completed/Archived/All buttons become a tablist (roles, selection, panel link, roving focus, 44px targets) and the list below is their tabpanel.",
		apply: (text) =>
			text
				.replace(
					'<div class="flex gap-1 bg-muted rounded-lg p-1 overflow-x-auto scrollbar-none">',
					'<div role="tablist" aria-label="Session lists" class="flex gap-1 bg-muted rounded-lg p-1 overflow-x-auto scrollbar-none">',
				)
				.replace(DASHBOARD_TAB, (_m, title: string | undefined, rest: string, label: string) => {
					const id = label.toLowerCase();
					const selected = id === "active";
					return `<button type="button" role="tab" id="dashboard-tab-${id}" data-tab-id="${id}" aria-selected="${selected}" aria-controls="dashboard-panel-${id}"${title ?? ""} tabindex="${selected ? 0 : -1}" class="min-h-11 min-w-11 md:min-h-8 md:min-w-8 shrink-0 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${rest}">${label}</button>`;
				}),
	},
	{
		id: "M4-dashboard-tabpanel",
		golden: "dashboard",
		reason: "M4: the session list is the tabpanel the dashboard tabs control.",
		apply: (text) =>
			text.replace(
				/<div>\n(<div class="grid)/,
				'<div role="tabpanel" id="dashboard-panel-active" aria-labelledby="dashboard-tab-active">\n$1',
			),
	},
	{
		id: "M4-open-session-links",
		golden: "shell",
		reason:
			"M4: the open-session strip was divs with role=tab and no tabpanel; each session is now a link (aria-current when open) with its own labelled close button, in a navigation landmark, at 44px (32px from md) targets.",
		apply: (text) =>
			text
				.replace(
					/<div class="flex-shrink-0 z-20 surface-glass border-b border-border">\n<div class="flex items-stretch overflow-x-auto px-1 md:px-2" style="scrollbar-width:thin">/,
					'<nav aria-label="Open sessions" class="flex-shrink-0 z-20 surface-glass border-b border-border">\n<ul class="flex items-stretch overflow-x-auto px-1 md:px-2" style="scrollbar-width:thin">',
				)
				.replace(
					SHELL_STRIP_ITEM,
					(
						_m,
						name: string,
						style: string,
						tone: string,
						bars: string,
						label: string,
						aria: string,
						close: string,
					) =>
						`<li ${style} class="group relative flex items-center flex-shrink-0 transition-colors border-r border-border/60 ${tone}">\n${bars}<a title="${name}" class="flex min-h-11 items-center pl-3 pr-1.5 py-2 text-xs font-mono max-w-[9rem] md:min-h-8 md:max-w-[11rem] focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 " href="/sessions/${SHELL_SESSION_IDS[name]}" data-discover="true">\n<span class="truncate">${label}</span>\n</a>\n<button type="button" aria-label="${aria}" class="flex min-h-11 min-w-11 items-center justify-center rounded ${close} md:min-h-8 md:min-w-8">`,
				)
				.replace(/<\/button>\n<\/div>\n<li /, "</button>\n</li>\n<li ")
				.replace(
					/<\/button>\n<\/div>\n<\/div>\n<\/div>\n<main/,
					"</button>\n</li>\n</ul>\n</nav>\n<main",
				),
	},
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
		id: "M3-no-observed-chip",
		golden: "dashboard-grid",
		reason:
			"M3: the 'observed' chip was on every card (the normal case); a card now names only the exception, 'Launched here', so these sessions show no mode chip.",
		apply: (text) =>
			dropLines(text, /^<span title="Session mode: observed" class="[^"]*">observed<\/span>$/),
	},
	{
		id: "M3-supervisor-blurb",
		golden: "settings",
		reason:
			"M3: the Local Supervisor card's 'Phase 2 orchestration ...' sentence is replaced by one that says what a supervisor is.",
		apply: (text) =>
			text.replace(
				"Phase 2 orchestration uses a local supervisor for capability reporting and launch validation. No sessions are launched yet.",
				"A supervisor is a small program on a machine that runs sessions for AgentPulse. It tells AgentPulse what the machine can run and starts sessions on it.",
			),
	},
	{
		id: "notification-opt-in-rows",
		golden: "settings",
		reason:
			"Notification noise: Settings > Appearance gains two browser-local switches, 'Notify on every turn' and 'Notify when a session starts', after the project colour row.",
		apply: (text) => {
			const row = (LABEL: string, DETAIL: string) =>
				[
					`<div class="flex items-center justify-between gap-4 border-t border-border pt-4 mt-4">`,
					"<div>",
					`<p class="text-sm text-foreground">${LABEL}</p>`,
					`<p class="text-xs text-muted-foreground">${DETAIL}</p>`,
					"</div>",
					`<button type="button" role="switch" aria-checked="false" aria-label="${LABEL}" class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-ring" style="background-color:hsl(var(--muted))">`,
					`<span class="inline-block h-4 w-4 rounded-full bg-card border border-border transition-transform" style="transform:translateX(4px)">`,
					"</span>",
					"</button>",
					"</div>",
					"",
				].join("\n");
			const rows =
				row(
					"Notify on every turn",
					"Notify each time an agent stops, instead of once it’s your turn. This browser only.",
				) +
				row(
					"Notify when a session starts",
					"Show a notification for each new session. This browser only.",
				);
			const anchor = text.indexOf("Project color tint");
			const end = text.indexOf("</section>", anchor);
			return `${text.slice(0, end)}${rows}${text.slice(end)}`;
		},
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
