import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCHED_HERE_LABEL, modeChipText } from "./display-text.js";
import {
	IDLE_STATUS_FILTER_LABEL,
	SEARCH_EVENT_TYPE_LABELS,
	SEARCH_EVENT_TYPE_OPTIONS,
	eventTypeLabel,
} from "./event-type-labels.js";
import { PAGE_REGISTRY } from "./page-registry.js";

/**
 * Plain words (UI usability audit M3). Table-driven: each row names a file and the jargon its on-screen text must
 * not contain, so a later edit that brings a word back fails here. Comment lines are skipped (a comment may say
 * what a thing is called in the code); identifiers such as `hitlOpen` are lower case and never match.
 */
const WEB = join(import.meta.dir, "..");
const TABLE: Array<{ file: string; banned: RegExp; why: string }> = [
	{ file: "components/inbox/shared/KindBadge.tsx", banned: /\bHITL\b/, why: "approval badge" },
	{
		file: "components/settings/TelegramChannelPanel.tsx",
		banned: /\bHITL\b/,
		why: "toasts and confirms",
	},
	{ file: "components/settings/TelegramChannelList.tsx", banned: /\bHITL\b/, why: "channel stats" },
	{ file: "components/settings/DiscordChannelPanel.tsx", banned: /\bHITL\b/, why: "channel stats" },
	{ file: "components/settings/AiSettingsPanel.tsx", banned: /\bHITL\b/, why: "kill switch note" },
	{ file: "components/session-detail/AiPanel.tsx", banned: /\bHITL\b/, why: "channel select note" },
	{
		file: "pages/SearchPage.tsx",
		banned: /\bHITL\b|Lifecycle:|User prompt"|Assistant message"/,
		why: "filters",
	},
	{ file: "pages/SettingsPage.tsx", banned: /Phase \d|orchestration/, why: "supervisor card" },
	{
		file: "components/templates/TemplateEditor.tsx",
		banned: /launch contract/,
		why: "editor note",
	},
	{
		file: "components/templates/TemplatePreview.tsx",
		banned: /launch contract/,
		why: "preview note",
	},
	{ file: "pages/InboxPage.tsx", banned: /Operator inbox/, why: "page title" },
	{ file: "lib/page-registry.ts", banned: /Operator inbox/, why: "page title" },
	{ file: "components/FirstRunWelcome.tsx", banned: /observed only/, why: "first-run note" },
];

function visibleLines(file: string): string[] {
	return readFileSync(join(WEB, file), "utf8")
		.split("\n")
		.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && !/\{\/\*/.test(line));
}

describe("jargon is gone from the listed components", () => {
	for (const { file, banned, why } of TABLE) {
		test(`${file} (${why})`, () => {
			expect(visibleLines(file).filter((line) => banned.test(line))).toEqual([]);
		});
	}

	test("the check can fail (positive control)", () => {
		expect(/\bHITL\b/.test('"HITL requests will be delivered"')).toBe(true);
		expect(/\bHITL\b/.test("const hitlOpen = 1")).toBe(false);
	});
});

describe("the words that replaced it", () => {
	test("search event types are said in plain words, and an unknown name is shown as it came", () => {
		expect(eventTypeLabel("UserPromptSubmit")).toBe("Prompt");
		expect(eventTypeLabel("AssistantMessage")).toBe("Reply");
		expect(eventTypeLabel("AiHitlRequest")).toBe("Approval request");
		expect(eventTypeLabel("SomethingNew")).toBe("SomethingNew");
		expect(eventTypeLabel("toString")).toBe("toString");
		expect(SEARCH_EVENT_TYPE_OPTIONS.map((o) => String(o.value))).toEqual(
			Object.keys(SEARCH_EVENT_TYPE_LABELS),
		);
		for (const { label } of SEARCH_EVENT_TYPE_OPTIONS) expect(label).not.toMatch(/[a-z][A-Z]|HITL/);
	});

	test("the idle filter no longer says 'Lifecycle'", () => {
		expect(IDLE_STATUS_FILTER_LABEL).not.toContain("Lifecycle");
	});

	test("a card names only the exception: observed says nothing, anything AgentPulse started says 'Launched here'", () => {
		expect(modeChipText({ mode: "observed" })).toBeNull();
		for (const mode of ["interactive", "headless", "managed"]) {
			expect(modeChipText({ mode })).toBe(LAUNCHED_HERE_LABEL);
		}
	});

	test("the inbox page title is not 'Operator inbox' and still differs from its tab", () => {
		expect(PAGE_REGISTRY.inbox.heading).toBe("Needs your attention");
	});
});
