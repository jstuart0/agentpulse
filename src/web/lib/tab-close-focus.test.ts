import { describe, expect, test } from "bun:test";
import { neighbourAfterClose } from "./tab-close-focus.js";

describe("neighbourAfterClose", () => {
	test("the session that takes the closed one's place, else the one before it, else none", () => {
		expect(neighbourAfterClose(["a", "b", "c"], "b")).toBe("c");
		expect(neighbourAfterClose(["a", "b", "c"], "c")).toBe("b");
		expect(neighbourAfterClose(["a"], "a")).toBeNull();
		expect(neighbourAfterClose(["a", "b"], "zzz")).toBeNull();
	});
});
