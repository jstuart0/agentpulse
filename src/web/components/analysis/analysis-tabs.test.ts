import { describe, expect, test } from "bun:test";
import { nextTab } from "./analysis-tabs.js";

describe("tab keys", () => {
	const order = ["reports", "worklog"] as const;
	test("arrows wrap, Home and End jump, other keys do nothing", () => {
		expect(nextTab(order, "reports", "ArrowRight")).toBe("worklog");
		expect(nextTab(order, "worklog", "ArrowRight")).toBe("reports");
		expect(nextTab(order, "reports", "ArrowLeft")).toBe("worklog");
		expect(nextTab(order, "worklog", "Home")).toBe("reports");
		expect(nextTab(order, "reports", "End")).toBe("worklog");
		expect(nextTab(order, "reports", "a")).toBeNull();
	});
});
