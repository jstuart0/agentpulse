import { describe, expect, test } from "bun:test";
import type { Session } from "../../shared/types.js";
import { liveMembership } from "./live-membership.js";

const s = (extra: Record<string, unknown>) => ({ sessionId: "x", ...extra }) as unknown as Session;

describe("liveMembership", () => {
	test("everyone and every machine: always in", () => {
		const m = liveMembership({ owner: "all", excludeScratch: false }, "me-id");
		expect(m(s({ ownerUserId: "other", machine: "m1" }))).toBe("in");
	});

	test("an owner scope: another person's row is out, mine is in, a row with no owner info is unknown", () => {
		const m = liveMembership({ owner: "me", excludeScratch: false }, "me-id");
		expect(m(s({ ownerUserId: "other" }))).toBe("out");
		expect(m(s({ ownerUserId: "me-id" }))).toBe("in");
		expect(m(s({}))).toBe("unknown");
	});

	test("a machine scope: another machine is out, none reported is out, a row with no machine field is unknown", () => {
		const m = liveMembership({ owner: "all", excludeScratch: false, host: "laptop" }, null);
		expect(m(s({ machine: "laptop" }))).toBe("in");
		expect(m(s({ machine: "desk" }))).toBe("out");
		expect(m(s({ machine: null }))).toBe("out");
		expect(m(s({}))).toBe("unknown");
	});

	test("out wins over unknown", () => {
		const m = liveMembership({ owner: "me", excludeScratch: false, host: "laptop" }, "me-id");
		expect(m(s({ ownerUserId: "other" }))).toBe("out");
		expect(m(s({ ownerUserId: "me-id", machine: "desk" }))).toBe("out");
	});
});
