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
		const heading = source.indexOf("<PageHeading");
		const notice = source.indexOf("<InsecureCookiesNotice");
		const sections = source.indexOf("settingsSectionOrder(ui.showTeamCopy)");
		const branch = source.indexOf("isLocalAccount &&");
		expect(branch).toBeGreaterThan(-1);
		// The branch lives in the sections table above the page's own return; the notice is in the return.
		expect(branch).toBeLessThan(heading);
		expect(heading).toBeLessThan(notice);
		expect(notice).toBeLessThan(sections);
	});
});
