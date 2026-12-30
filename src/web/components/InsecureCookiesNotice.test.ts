import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { insecureCookiesNoticeText } from "./InsecureCookiesNotice.js";

describe("insecureCookiesNoticeText", () => {
	test("is the same sentence for every signed-in source", () => {
		// The function takes no viewer, so a local and a forwardauth user can't differ.
		const text = insecureCookiesNoticeText({ auth: { insecureCookies: true } });
		expect(text).toContain("AGENTPULSE_INSECURE_COOKIES");
		expect(text).toContain("serve AgentPulse over HTTPS");
		expect(insecureCookiesNoticeText({ auth: { insecureCookies: true } })).toBe(text);
	});

	test("renders for a member: the capabilities a member receives carry the flag, and the text has no viewer input", () => {
		const memberCaps = {
			auth: { required: true, insecureCookies: true },
			caller: { role: "user" },
		};
		expect(insecureCookiesNoticeText(memberCaps)).toContain("AGENTPULSE_INSECURE_COOKIES");
	});

	test("is null for false, for no auth block and before capabilities load", () => {
		expect(insecureCookiesNoticeText({ auth: { insecureCookies: false } })).toBeNull();
		expect(insecureCookiesNoticeText({})).toBeNull();
		expect(insecureCookiesNoticeText(null)).toBeNull();
	});

	test("the Settings page mounts it under the heading, outside the local-account branch", () => {
		const source = readFileSync(join(import.meta.dir, "../pages/SettingsPage.tsx"), "utf8");
		const branch = source.indexOf("isLocalAccount &&");
		// The page builds the notice and the sections once, then draws them after the heading in its tree.
		const notice = source.indexOf("<InsecureCookiesNotice");
		const heading = source.indexOf("<PageHeading");
		const drawnNotice = source.indexOf("{notices}", heading);
		const drawnSections = source.indexOf("{sectionList}", drawnNotice);
		expect(branch).toBeGreaterThan(-1);
		// The branch lives in the sections table above the page's own return; the notice is in the return.
		expect(branch).toBeLessThan(notice);
		expect(heading).toBeGreaterThan(notice);
		expect(drawnNotice).toBeGreaterThan(heading);
		expect(drawnSections).toBeGreaterThan(drawnNotice);
	});
});
