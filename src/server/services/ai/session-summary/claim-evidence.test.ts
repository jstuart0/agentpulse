import { describe, expect, test } from "bun:test";
import {
	type LedgerFactForVerify,
	type LedgerForVerify,
	backsAccomplishment,
	backsClaim,
	editedAfter,
	idNumber,
	judgeValidation,
	scrubber,
	storedFact,
	timeOf,
} from "./claim-evidence.js";

const fact = (over: Partial<LedgerFactForVerify>): LedgerFactForVerify => ({
	kind: "command",
	at: "2026-12-01T10:00:00.000Z",
	observed: true,
	result: "ok",
	shown: true,
	...over,
});

const ledgerOf = (entries: Record<string, LedgerFactForVerify>): LedgerForVerify => ({
	ids: new Map(Object.entries(entries)),
	recorded: { paths: [], commands: [] },
});

describe("backsClaim", () => {
	test("an ok, shown, observed command backs a claim (positive control)", () => {
		expect(backsClaim(fact({}))).toBe(true);
	});
	test("an observed edit that did not fail backs a claim (positive control)", () => {
		expect(backsClaim(fact({ kind: "edit", result: undefined, shown: undefined }))).toBe(true);
	});
	test("a failed observed command backs nothing", () => {
		expect(backsClaim(fact({ result: "failed" }))).toBe(false);
	});
	test("a claimed fact backs nothing", () => {
		expect(backsClaim(fact({ observed: false }))).toBe(false);
	});
	test("a command that was not shown backs nothing", () => {
		expect(backsClaim(fact({ shown: false }))).toBe(false);
		expect(backsClaim(fact({ shown: undefined }))).toBe(false);
	});
});

describe("backsAccomplishment", () => {
	test("an observed edit backs an accomplishment", () => {
		expect(backsAccomplishment(fact({ kind: "edit", result: undefined, shown: undefined }))).toBe(
			true,
		);
	});
	test("a passing validation backs an accomplishment", () => {
		expect(backsAccomplishment(fact({ kind: "validation" }))).toBe(true);
	});
	test("a passing read-only command (ls) backs a claim but not an accomplishment", () => {
		const ls = fact({ kind: "command", verb: "ls" });
		expect(backsClaim(ls)).toBe(true);
		expect(backsAccomplishment(ls)).toBe(false);
	});
	test("a failed validation backs nothing", () => {
		expect(backsAccomplishment(fact({ kind: "validation", result: "failed" }))).toBe(false);
	});
});

describe("judgeValidation and editedAfter", () => {
	test("passed when every cited validation passed and no later edit", () => {
		const v = fact({ kind: "validation" });
		expect(judgeValidation("passed", [v], ledgerOf({ E1: v })).result).toBe("passed");
	});
	test("an edit after the validation makes it unknown", () => {
		const v = fact({ kind: "validation", at: "2026-12-01T10:00:00.000Z" });
		const e = fact({ kind: "edit", at: "2026-12-01T11:00:00.000Z", result: undefined });
		const j = judgeValidation("passed", [v], ledgerOf({ E1: v, E2: e }));
		expect(j).toEqual({ result: "unknown", reason: "edited_after_validation" });
		expect(editedAfter(ledgerOf({ E2: e }), timeOf(v.at))).toBe(true);
	});
	test("a cited failed validation cannot support passed", () => {
		const v = fact({ kind: "validation", result: "failed" });
		expect(judgeValidation("passed", [v], ledgerOf({ E1: v })).result).toBe("unknown");
	});
});

describe("small helpers", () => {
	test("storedFact drops observed and shown", () => {
		const out = storedFact(fact({ validationClass: "test" }));
		expect(out).toEqual({
			kind: "command",
			at: "2026-12-01T10:00:00.000Z",
			result: "ok",
			validationClass: "test",
		});
	});
	test("idNumber reads the numeric part", () => {
		expect(idNumber("E42")).toBe(42);
	});
	test("scrubber removes the nonce and collapses lines", () => {
		const scrub = scrubber("NONCE123", undefined);
		expect(scrub("a\nb")).toBe("a b");
	});
});
