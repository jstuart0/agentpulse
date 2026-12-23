import { describe, expect, test } from "bun:test";
import { judge, parseCases } from "./check-junit-cases.js";

const wrap = (cases: string): string =>
	`<?xml version="1.0"?><testsuites><testsuite name="s">${cases}</testsuite></testsuites>`;
const pass = (n: string): string => `<testcase name="${n}" classname="" />`;
const skip = (n: string): string => `<testcase name="${n}"><skipped /></testcase>`;
const fail = (n: string): string => `<testcase name="${n}"><failure type="X" /></testcase>`;

describe("check-junit-cases", () => {
	test("positive control: a passing, unique case is accepted", () => {
		expect(judge(wrap(pass("a: b")), ["a: b"], false).ok).toBe(true);
	});
	test("a planted skipped case is refused", () => {
		expect(judge(wrap(skip("a")), ["a"], false).ok).toBe(false);
	});
	test("a planted failing case is refused", () => {
		expect(judge(wrap(fail("a")), ["a"], false).ok).toBe(false);
	});
	test("a duplicated name is refused", () => {
		expect(judge(wrap(pass("a") + pass("a")), ["a"], false).ok).toBe(false);
	});
	test("a missing name is refused", () => {
		expect(judge(wrap(pass("a")), ["b"], false).ok).toBe(false);
	});
	test("--expect-fail accepts a failing case and refuses a passing or skipped one", () => {
		expect(judge(wrap(fail("a")), ["a"], true).ok).toBe(true);
		expect(judge(wrap(pass("a")), ["a"], true).ok).toBe(false);
		expect(judge(wrap(skip("a")), ["a"], true).ok).toBe(false);
	});
	test("names with xml escapes match", () => {
		expect(
			judge(wrap(pass("it&apos;s &quot;x&quot; &amp; &lt;y&gt;")), [`it's "x" & <y>`], false).ok,
		).toBe(true);
	});
	test("an unparsable file is refused", () => {
		expect(parseCases("garbage")).toBeNull();
		expect(judge("garbage", ["a"], false).ok).toBe(false);
	});
});
