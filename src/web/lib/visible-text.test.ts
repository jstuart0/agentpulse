import { describe, expect, test } from "bun:test";
import { visibleText } from "./visible-text.js";

describe("visibleText", () => {
	test("shows characters that hide or reorder text", () => {
		expect(visibleText("a\u202Eb\u200Bc")).toBe("a[U+202E]b[U+200B]c");
		expect(visibleText("x\u2028y\u00A0z\u0000")).toBe("x[U+2028]y[U+00A0]z[U+0000]");
		expect(visibleText("a\nb")).toBe("a[U+000A]b");
		expect(visibleText("\u{E0041}")).toBe("[U+E0041]");
	});

	test("shows a lone surrogate and leaves a pair alone", () => {
		expect(visibleText("a\uD800b")).toBe("a[U+D800]b");
		expect(visibleText("\u{1F600}")).toBe("\u{1F600}");
	});

	test("leaves tabs and ordinary spaces alone", () => {
		expect(visibleText("\ta b")).toBe("\ta b");
	});

	test("drops one trailing carriage return and shows any other", () => {
		expect(visibleText("a\r")).toBe("a");
		expect(visibleText("a\rb\r\r")).toBe("a[U+000D]b[U+000D]");
	});
});
