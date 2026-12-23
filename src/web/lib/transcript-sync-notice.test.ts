import { describe, expect, test } from "bun:test";
import { transcriptSyncNotice } from "./transcript-sync-notice.js";

describe("transcriptSyncNotice", () => {
	test("the inputs that give text are exactly team_mode, off, rules_invalid, rules_unverifiable and rules_home_mismatch", () => {
		const inputs = {
			team_mode: { reason: "team_mode" as const },
			off: { reason: "off" as const },
			rules_invalid: { reason: "rules_invalid" as const },
			rules_unverifiable: { reason: "rules_unverifiable" as const },
			rules_home_mismatch: { warning: "rules_home_mismatch" as const },
		};
		const withText = Object.entries(inputs)
			.filter(([, input]) => transcriptSyncNotice(input) !== null)
			.map(([name]) => name);
		expect(new Set(withText)).toEqual(new Set(Object.keys(inputs)));
		const texts = Object.values(inputs).map((input) => transcriptSyncNotice(input));
		expect(new Set(texts).size).toBe(5);
	});

	test("an active sync, a missing status and an older server give nothing", () => {
		expect(transcriptSyncNotice({})).toBeNull();
		expect(transcriptSyncNotice(undefined)).toBeNull();
		expect(transcriptSyncNotice(null)).toBeNull();
	});
});
