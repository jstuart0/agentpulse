#!/usr/bin/env bun
/**
 * AGEN-69: the web bundle must not grow without someone deciding it should.
 *
 *   bun run build && bun scripts/check-web-bundle-budget.ts
 *   bun scripts/check-web-bundle-budget.ts --scale 0.5     # self-test: must exit non-zero
 *   bun scripts/check-web-bundle-budget.ts --dir <assets>  # check another build's assets
 *
 * Limits are gzipped bytes of the built chunks, set from what the build measured at the end of
 * phase 8 plus modest headroom. Base (before the Summary work): SessionDetailPage 19,952,
 * DashboardPage 22,878, index 116,568. The plan allows the session page + 8 kB and the others
 * + 1 kB; measured after the phase 8 review fixes: 22,260, 23,003 and 117,056; the lazy panel 11,582. The Summary panel is a lazy chunk the page loads only when the tab opens, so a person
 * who never opens it never pays for it. After merging v0.7.2 (the dashboard machine filter, which grew the base
 * to DashboardPage 26,258 and index 116,943 on its own) the limits were re-based on that base + the same
 * modest headroom; measured with the Summary work: DashboardPage 26,341, index 117,586. AGEN-85 and AGEN-86 (the probe before a reload, the
 * paused socket's slow retry) measured index 118,197 and moved its limit to 118,400. AGEN-87 (the Codex approval card, a lazy chunk the page loads only for a managed Codex session) measured
 * CodexApprovalCard 9,385 and left every other limit where it was: index 118,191, SessionDetailPage 20,855, DashboardPage 26,393. The review of that card (ruby's phase 6 findings: the double-tap guards, the changed-request line, the per-file diff flags, the outcome in the dialog) is what raised its own limit to 12,000 (measured 11,626); the card has never shipped, and the limit exists to catch growth. The review measured index 118,196 and SessionDetailPage 20,926. AGEN-91 (the Codex prompt box: its states and copy, the send/follow hook, the failed-turn row, and the session-action access moved here from index) took SessionDetailPage to 23,943 and moved its limit to 24,500, and gave index back 130 bytes (118,271). AGEN-115 (taking a Codex session over and resuming one: the attempt, the labels, the Resume button and every refusal's sentence on the session page; the card, dialog and machine list as their own lazy chunk) measured
 * SessionDetailPage 25,321, SessionTakeoverCard 4,939 and index 118,384 (the two api methods and one error sentence), and moved the page limit to 25,900, the index limit to 118,600 and added the card's at 5,400. No chunk may carry zod (the
 * validating schema is server-only).
 * AGEN-117 P4 (the approval card learns a takeover fork of a Claude Code session: its two request kinds, the
 * write and decided-elsewhere copy, the peer-message notice and the focus rule for a row that closes itself)
 * took CodexApprovalCard from 11,641 to 13,475 and moved its limit to 13,600. SessionDetailPage was already at
 * 27,721 at the start of P4 (the P3 composer and fork routing; the limit was not moved then); P4 adds 21 bytes
 * and the limit is re-based to 27,900 so the check can pass again and go on catching growth.
 * AGEN-117 P6 (continuing a Claude session from the dashboard: the fork's status block and mode line, the prompt
 * box's states for a fork, End and its confirmation, the per-turn lines in Conversation, the Claude sentence for
 * every refusal, the "Continued as" link on the original, and the dialog's own copy as part of the card's lazy
 * chunk) measured SessionDetailPage 29,906 (+2,164 on 27,742), SessionTakeoverCard 6,663 (+1,724 on 4,939) and
 * CodexApprovalCard 13,616 (+141: the focus plan and the peer-message notice, split out so they can be tested
 * without a DOM). Limits moved to 30,000, 6,700 and 13,700 (+2,100, +1,300, +100). The page and card growth is
 * the plan's exact copy (about 1.7 kB gzip of it is the dialog, the machine-list reasons and the sentences the
 * card chunk alone shows); nothing else on the page grew, and DashboardPage (+99) and index (+51) stay under
 * their limits unmoved.
 * AGEN-117 P6 fix round (the review's findings: the clean-name rule, an archived original's link, the host's failure
 * sentences worded with the machine and the original, the command's lead line and label, the dialog's focus and
 * descriptions, the version row's version and range) measured SessionDetailPage 30,173 (+267 on 29,906) and
 * SessionTakeoverCard 6,870 (+207 on 6,663); CodexApprovalCard was unchanged at 13,616. Limits moved again to
 * 30,300 and 6,950 (+300 and +250).
 * AGEN-119..123 (fork follow-ups: Stop turn and its outcomes, the owner-only tool-call detail panel and Details
 * control, per-call result words, MCP and subagent options in the Continue dialog and their cards) measured
 * SessionDetailPage 34,782 (+4,609 on 30,173), CodexApprovalCard 15,022 (+1,406: the mcp and agent request kinds)
 * and SessionTakeoverCard 7,904 (+1,034: the dialog's two opt-in options and their consent copy); DashboardPage
 * 26,444 and index 118,531 stay under their limits unmoved. Limits moved to 35,100, 15,300 and 8,200.
 * AGEN-142 Phase 1 (ordered loads on the session and Hosts pages: a shared request-order chunk of 173 bytes)
 * measured SessionDetailPage 35,032 (+250) and index 118,535 (+4); no limit moved. Phase 2 (tabs for sessions that
 * no longer exist: the gone test, the restored-tab check mounted in the tab strip, the batch store methods, the
 * name read and the gone card) measured SessionDetailPage 35,236 (+204) and index 119,109 (+574, the check and the
 * stores it uses live in index). Limits moved to 35,500 and 119,400 (measured + about 300).
 * AGEN-142 Phase 3 (unsent prompt drafts: the per-viewer draft store with its debounce, index, TTL and LRU, the
 * sending marker and the follow that resumes from it, the key scheme, and the box's restored-draft line and
 * Discard) measured SessionDetailPage 37,653 (+2,417 on 35,236; the plan expected +1.0 to 1.5 kB, the composer
 * hook rewrite and the two views' markup took the rest) and index 119,467 (+358: the sign-out purge pulls the
 * key scheme and the storage helper into index; the store itself stays in the page chunk). Limits moved to
 * 38,000 and 119,800 (measured + about 350).
 * AGEN-142 fix pass (codex r2 and ruby's review: the last send's outcome kept in the store, the inline "Draft
 * discarded. Undo" row with its focus rules, the gone card as its own component with the "Session deleted"
 * wording, the timeout and late-accept copy, the full-word draft age) measured SessionDetailPage 38,477 (+824)
 * and index 119,532 (+65). The page limit moved to 38,800 (measured + about 320); index stays at 119,800.
 * AGEN-141 (OpenCode, observed only): the agent type's registration and copy took index to 118,528 (+144 on 118,384),
 * so its limit moved to 119,000. The Setup page gained an OpenCode toggle and a lazy chunk, OpenCodePluginFiles, that
 * carries both plugin texts (the only chunk that does; setup-steps.ts and the index chunk's static graph import
 * nothing of them, held by setup-steps.test.ts). Measured SetupPage 9,774 (a new budget entry) and
 * OpenCodePluginFiles 23,196 (the two plugin texts, which a person who never picks OpenCode never fetches).
 * AGEN-155 phase 3 (the update notice: the update store, the sync that rereads it, the badge in both top bars, the
 * stale-tab line, the red banner and the words they show) measured index 123,674 (+3,996 on 119,678). The store and
 * sync are about 570 of it; the badge, the notices, their view logic, the announcement hook and the notice copy are
 * the rest, because they render in Layout and the top bars on every page. Everything only the lazy Settings and Hosts
 * pages show is kept out of index: the Updates panel and its logic, the command templates, the panel and host
 * sentences (update-outcome-copy.ts; index imports only update-notice-copy.ts) and the copy button. The updater's
 * outcome table is in no chunk yet. The limit moved to 123,800 (measured + about 125). Making the badge and notices a
 * lazy chunk behind a small gate would recover most of the roughly 3,400 they cost, at the price of tracking the
 * state change outside the lazy part so a screen reader is still told when a state turns red; not done here.
 * AGEN-162 (the New session dialog): the dialog, its hook, the quick-launch rules and the preview client are a lazy
 * chunk, NewSessionDialog (9,912), that loads when the dialog opens; the first-run card's offer is another,
 * FirstRunLaunchOffer (927). The first build with the dialog imported eagerly measured index 134,923 and
 * DashboardPage 30,318 against 123,800 and 27,200; lazy loading, a sign-out that reaches the dialog's memory by a
 * window event instead of an import, and preload lists that name the dialog's chunk only for the dialog's own import
 * brought them to index 123,784 (base 123,757) and DashboardPage 27,175 (base 26,306) without moving either limit.
 * AGEN-188 phase 1 (the Low batch and M5/H4 on the dashboard: the phone card's labelled menu button and its action list,
 * the page heading that goes screen-reader-only in the Current layout, the plural/date helpers) took DashboardPage from 27,304 to
 * 27,624 (+320) with the menu's open row already a lazy chunk (CardMenuPanel); the limit moved to 27,800. Index and every
 * other budgeted chunk stayed under their limits unmoved.
 * AGEN-166 (editing the work log: the editor, the version list, the day's flows and their copy, and the shared
 * clipboard fallback) gave AnalysisPage a budget: 10,038 before, 16,985 with it. Naming versions, the on-screen
 * confirmation of a write and the editor's conflict and removed states brought it to 17,489; reading an open day
 * again (on focus and every 30 s) and the write tokens brought it to 17,966.
 * AGEN-188 phase 4 step 0 and H6 (the last-layout hint that stops a Classic viewer's flash of Current; the session list's
 * store, feeds and slots) measured index 124,400 (+556 on 123,844), SessionDetailPage 41,725 (+32 on 41,693, shared
 * modules shifting between chunks) and CurrentSessionHeader 4,803; limits moved to 124,700, 41,800 and 4,900.
 * AGEN-188 phase 4 (M1, the pinned row, M9): the grouped nav is eager (the sidebar and drawer must render with the page, and
 * Layout-nav.test.tsx renders them without lazy chunks), so index grew again, to 125,112 (+712 on the list's 124,400); the
 * limit moved to 125,400. The plan's "about 500 bytes eager" was exceeded by the nav grouping (section data, the icon
 * component, three icon paths); everything else is lazy. OpenSessionsRow carries the pinned-row choice and its Settings
 * toggle (1,202; the limit moved to 1,320) and LayoutSwitch a lazy boundary for the toggle and the focus return after a switch (1,590; limit 1,740).
 * AGEN-188 phase 4b (the project tree; baseline index 125,110): the tree is the lazy chunk SessionTreePanel (6,219) and its
 * Settings control SessionListModeToggle (644); index grew 19, the two new lazy chunks' names in its preload map (the two per-viewer keys sit under the layoutNav prefix, which the cohort
 * snapshot and the resolver already ignore), SessionListChrome grew 345 (to 5,408) and LayoutSwitch 65 (to 1,650).
 * AGEN-188 phase 4 browser-review fixes (hold the order only, Close/Hide sessions, the Show/Hide button, the skip link, the
 * list's search box, scrolling the current row into view, the rail's labels and its way to expand, the intro strip above
 * main on session pages, a 44px phone menu button, a sticky Settings index): index 125,296 (+167, all in Layout and two
 * store helpers), SessionListChrome 6,521 (+1,113: two icons, the search box, the header button, the skip link and the
 * focus return), SessionTreePanel 6,395, SettingsIndex 1,000.
 * The dialog must not be in index: `DIALOG_MARKERS` below are strings only the dialog chunk may carry.
 * AGEN-183 phase 1 (a real line diff in the tool block: the Myers diff, the shared diff renderer and the hidden
 * character markers) measured SessionDetailPage 40,107 (+1,353 on a base build of 38,754). The limit moved to
 * 40,400 (measured + about 300).
 * AGEN-183 phase 4 (the Changes tab: its own lazy chunk, SessionChangesTab, measured 7,004) added to the
 * session page only the lazy boundary and its panel branch, the newest-edit check with the shared file-change
 * module it reads, the tab button's scroll into view and the "Too different" note: SessionDetailPage measured
 * 40,770, so its limit moved to 41,100 (measured + about 330). index is 122,041 and was not moved.
 * AGEN-183 review fixes (markers and buttons for edits missing from an open file, focus on what a button
 * brings, spoken notices, the quiet-stretch note) measured SessionChangesTab 7,901. Its limit moved to 8,200.
 * With the approximate-count, final-line-break, notebook-cell and OpenCode wording: SessionChangesTab 8,116,
 * SessionDetailPage 40,881, index 122,033. No limit moved; the Changes chunk is under its 8,200.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export interface Budget {
	chunk: string;
	/** Largest gzipped size, in bytes. */
	maxGzip: number;
	/** What the build measured when the limit was set; the limit is at most this plus HEADROOM. */
	measured: number;
}

/** The most a limit may sit above what was measured. */
export const HEADROOM = 0.1;
export interface Finding {
	chunk: string;
	gzip: number | null;
	max: number;
	ok: boolean;
}

export const BUDGETS: Budget[] = [
	{ chunk: "SessionDetailPage", maxGzip: 41_800, measured: 41_725 },
	{ chunk: "SessionSummaryTab", maxGzip: 12_500, measured: 11_582 },
	{ chunk: "SessionChangesTab", maxGzip: 8_200, measured: 7_901 },
	{ chunk: "CodexApprovalCard", maxGzip: 15_300, measured: 15_022 },
	{ chunk: "SessionTakeoverCard", maxGzip: 8_200, measured: 7_904 },
	// AGEN-164: +200 over the quick-launch limit (27,200). It pays for the usage overview and the card chip lazy
	// boundaries (about 104 bytes measured at 3184653e: 27,175 on main, 27,304 with usage) plus a small allowance;
	// the usage code itself lives in the UsageOverview chunk.
	// Recent sessions (the Recent tab, its window and the finished-work grouping): 28,338, limit unchanged; the day
	// sections, the window control and the empty Recent tab are the FinishedWork chunk below.
	{ chunk: "DashboardPage", maxGzip: 28_400, measured: 28_338 },
	{ chunk: "FinishedWork", maxGzip: 2_900, measured: 2_667 },
	// 125,407 with the session-list report (the layout switch reads the stored list to report it); limit moved by 100.
	{ chunk: "index", maxGzip: 125_500, measured: 125_407 },
	{ chunk: "SetupPage", maxGzip: 10_300, measured: 9_774 },
	{ chunk: "OpenCodePluginFiles", maxGzip: 24_000, measured: 23_905 },
	{ chunk: "NewSessionDialog", maxGzip: 10_800, measured: 9_912 },
	{ chunk: "FirstRunLaunchOffer", maxGzip: 1_150, measured: 1_074 },
	// AGEN-164: usage, two lazy chunks; index grew 73 bytes (three api methods), under its limit.
	{ chunk: "SessionUsagePanel", maxGzip: 1_645, measured: 1_495 },
	{ chunk: "UsageOverview", maxGzip: 1_330, measured: 1_248 },
	{ chunk: "AnalysisPage", maxGzip: 18_300, measured: 17_966 },
	// AGEN-188 phase 0: the layout switch and its boot work are lazy chunks; the entry carries the load snapshot, the
	// hook that asks for the boot work and two slots (index grew about 540 bytes, under its limit).
	{ chunk: "LayoutSwitch", maxGzip: 1_740, measured: 1_650 },
	{ chunk: "layoutBoot", maxGzip: 400, measured: 376 },
	// AGEN-188 phase 2: the shared tab list (a chunk both layouts and the dashboard share), and the Current-only
	// pieces, each loaded only for what needs it: the header with its tab bar and toolbar, the open-session row, and the
	// failure summary (only for a session that has a failure to name). The session page grew about 450 bytes (the layout
	// seam, three lazy boundaries, the failure predicate and the panel attributes); the limit moved to 41,700.
	{ chunk: "Tabs", maxGzip: 1_100, measured: 1_029 },
	{ chunk: "CurrentSessionHeader", maxGzip: 4_900, measured: 4_803 },
	// Phase 2 review finding 4: a failed tool call names its command and first error line (about 330 bytes of text building).
	{ chunk: "FailureSummary", maxGzip: 1_500, measured: 1_402 },
	{ chunk: "OpenSessionsRow", maxGzip: 1_320, measured: 1_202 },
	// AGEN-188 phase 3 (the release flip): the one-time "the default layout changed" strip and the small rules
	// it shares with the boot work (a separate chunk, so the boot chunk and the strip load it once). The dashboard grew
	// about 450 bytes (the Current summary, the grouped-card drop and row treatment, the usage toggle, the Total
	// note) and index about 165 (the store's flag and the strip's slot): DashboardPage moved to 28,400 and index
	// to 124,100 (measured + about 300).
	{ chunk: "LayoutIntroBanner", maxGzip: 850, measured: 782 },
	{ chunk: "layoutIntro", maxGzip: 270, measured: 246 },
	// AGEN-188 phase 4 (H6): the session list beside session pages is one lazy chunk (the bar, the pane, the
	// controller, the model and the panel), loaded only for the Current layout on a session page. The entry
	// carries the list's small store, the live-row and gone-session feeds and two lazy slots in Layout.
	// Codex diff-review r2: live rows now outdate reads in flight, leave a list that no longer holds them (owner, machine,
	// search) and say so on deletion (the two controllers and the shared membership rule): SessionListChrome 7,173, SessionTreePanel 7,033.
	{ chunk: "SessionListChrome", maxGzip: 7_300, measured: 7_173 },
	// AGEN-188 phase 4b (the project tree): its own lazy chunk (panel, controller, model, loaders), fetched only by a
	// viewer who picked "Project tree" in Settings, and the Settings control as another. The entry grew 19 bytes (the two
	// lazy chunks' names in its preload map; the per-viewer keys sit under the existing layoutNav prefix); SessionListChrome grew 345 (the arrangement choice and the lazy boundary) and LayoutSwitch 65.
	// Phase 4b review fixes: the project filter link, the display-only open node, scroll-into-view, the "You are here" mark and the
	// outside-a-project note (SessionTreePanel 6,758; SessionListChrome 6,657: the focus-into-the-list step). The entry did not move for them.
	{ chunk: "SessionTreePanel", maxGzip: 7_150, measured: 7_033 },
	{ chunk: "SessionListModeToggle", maxGzip: 700, measured: 644 },
	// AGEN-188 phase 4 (M9): the Settings section index, loaded only for the Current layout on the Settings page.
	{ chunk: "SettingsIndex", maxGzip: 1_050, measured: 1_000 },
	// AGEN-188 phase 5 (M5): the page container and header block every shell page draws, its own small chunk
	// (the registry's widths and the heading). The entry grew about 50 bytes (the card chip rule and one table).
	{ chunk: "PageShell", maxGzip: 600, measured: 551 },
];

/** Text only the New session dialog may carry: finding it in the entry or dashboard chunk means it went eager. */
export const DIALOG_MARKERS = ["Starts an agent on one of your hosts"];
/** The chunks that must not carry it. */
export const DIALOG_FREE_CHUNKS = ["index", "DashboardPage"];

/** Which of the chunks that must stay free of the dialog carry one of its markers. */
export function dialogLeaks(texts: Record<string, string>): string[] {
	return DIALOG_FREE_CHUNKS.filter((chunk) =>
		DIALOG_MARKERS.some((marker) => texts[chunk]?.includes(marker)),
	);
}

/** A missing chunk fails: a renamed chunk must not silently escape its budget. `scale` shrinks every limit (the self-test). */
export function checkBudget(
	sizes: Record<string, number>,
	budgets: Budget[],
	scale = 1,
): Finding[] {
	return budgets.map(({ chunk, maxGzip }) => {
		const max = Math.floor(maxGzip * scale);
		const gzip = Object.hasOwn(sizes, chunk) ? sizes[chunk] : null;
		return { chunk, gzip, max, ok: gzip !== null && gzip <= max };
	});
}

export function main(argv: string[] = process.argv.slice(2)): number {
	const option = (name: string): string | null => {
		const at = argv.indexOf(name);
		return at >= 0 ? (argv[at + 1] ?? null) : null;
	};
	const scale = Number(option("--scale") ?? 1);
	const dir = option("--dir") ?? join(import.meta.dir, "..", "dist", "web", "assets");
	let files: string[];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".js"));
	} catch {
		console.error(`No build at ${dir}. Run bun run build first.`);
		return 2;
	}
	const sizes: Record<string, number> = {};
	let zod: string | null = null;
	const texts: Record<string, string> = {};
	for (const file of files) {
		const bytes = readFileSync(join(dir, file));
		const name = file.replace(/-[\w-]{6,}\.js$/, "");
		if (DIALOG_FREE_CHUNKS.includes(name)) texts[name] = bytes.toString("utf8");
		sizes[name] = Math.max(sizes[name] ?? 0, gzipSync(bytes).length);
		if (!zod && bytes.includes("ZodError")) zod = file;
	}
	let failed = false;
	for (const f of checkBudget(sizes, BUDGETS, scale)) {
		console.log(
			`${f.ok ? "ok  " : "FAIL"} ${f.chunk}: ${f.gzip ?? "missing"} gzip bytes (limit ${f.max})`,
		);
		failed ||= !f.ok;
	}
	for (const chunk of dialogLeaks(texts)) {
		console.log(`FAIL ${chunk} carries the New session dialog; it must load lazily`);
		failed = true;
	}
	if (zod) {
		console.log(`FAIL ${zod} carries zod`);
		failed = true;
	}
	return failed ? 1 : 0;
}

if (import.meta.main) process.exit(main());
