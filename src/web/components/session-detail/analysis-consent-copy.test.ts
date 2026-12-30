import { describe, expect, test } from "bun:test";
import { CONSENT } from "./analysis-consent-copy.js";

describe("consent copy", () => {
	test("the consent help says what is sent and who in a team can read it", () => {
		expect(CONSENT.help).toContain(
			"A report reads its recorded prompts, messages and tool activity and sends excerpts of them to the model provider set up for this AgentPulse.",
		);
		expect(CONSENT.help).toContain(
			"In team mode, an admin can read every report that includes this session.",
		);
	});
});

describe("consent confirmation copy", () => {
	test("names the session and the count, and says it can't be undone", () => {
		expect(CONSENT.confirmTitle("slim-frog")).toBe("Remove slim-frog from analysis reports?");
		expect(CONSENT.confirmBody(2)).toBe(
			"This deletes 2 finished reports that include it. Edits to them are deleted too. Turning it back on won't restore them.",
		);
		expect(CONSENT.confirmBody(1)).toContain("1 finished report that includes it");
		expect(CONSENT.confirmBody(2)).toContain("that include it");
	});
});
