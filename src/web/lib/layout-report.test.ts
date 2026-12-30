import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import {
	REPORT_WINDOW_MS,
	parseLastReport,
	reasonForLoad,
	reportLayoutOnLoad,
	reportLayoutSwitch,
	reportSessionListSwitch,
	resetLayoutReportForTests,
	storedSessionList,
} from "./layout-report.js";

const store = new Map<string, string>();
const storage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, v),
};
let calls: Array<{ layout: string; reason: string; sessionList?: string }> = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
	store.clear();
	calls = [];
	resetLayoutReportForTests();
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/ui-layout")) calls.push(JSON.parse(String(init?.body)));
		throw new TypeError("offline");
	}) as unknown as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("the load trigger", () => {
	test("reports at most once per 24 h per viewer, and again after the window", () => {
		const t0 = 1_800_000_000_000;
		reportLayoutOnLoad(storage, "u1", "classic", t0);
		expect(calls).toEqual([{ layout: "classic", reason: "load" }]);
		resetLayoutReportForTests();
		reportLayoutOnLoad(storage, "u1", "classic", t0 + REPORT_WINDOW_MS - 1);
		expect(calls).toHaveLength(1);
		reportLayoutOnLoad(storage, "u2", "classic", t0 + 1);
		expect(calls).toHaveLength(2);
		resetLayoutReportForTests();
		reportLayoutOnLoad(storage, "u1", "classic", t0 + REPORT_WINDOW_MS);
		expect(calls).toHaveLength(3);
	});

	test("the first load where the effective layout differs from the last reported is default_change", () => {
		const t0 = 1_800_000_000_000;
		reportLayoutOnLoad(storage, "u1", "classic", t0);
		resetLayoutReportForTests();
		reportLayoutOnLoad(storage, "u1", "current", t0 + 1000);
		expect(calls[1]).toEqual({ layout: "current", reason: "default_change" });
		resetLayoutReportForTests();
		reportLayoutOnLoad(storage, "u1", "current", t0 + 2000);
		expect(calls).toHaveLength(2);
	});

	test("with no usable storage it reports once per page load", () => {
		const broken = {
			getItem() {
				throw new Error("denied");
			},
			setItem() {
				throw new Error("denied");
			},
		};
		reportLayoutOnLoad(broken, "anon", "classic");
		reportLayoutOnLoad(broken, "anon", "classic");
		expect(calls).toEqual([{ layout: "classic", reason: "load" }]);
	});

	test("a failed or refused request is ignored and not retried inside the window", async () => {
		const t0 = 1_800_000_000_000;
		reportLayoutOnLoad(storage, "u1", "classic", t0);
		await Promise.resolve();
		resetLayoutReportForTests();
		reportLayoutOnLoad(storage, "u1", "classic", t0 + 5000);
		expect(calls).toHaveLength(1);
	});
});

describe("the session list", () => {
	test("a Current report carries it and a Classic report never does", () => {
		reportLayoutOnLoad(storage, "u1", "current", 1_800_000_000_000, "tree");
		reportLayoutSwitch(storage, "u1", "classic", 1_800_000_000_001, "tree");
		reportLayoutSwitch(storage, "u1", "current", 1_800_000_000_002, "status");
		reportLayoutSwitch(storage, "u1", "current", 1_800_000_000_003);
		expect(calls).toEqual([
			{ layout: "current", reason: "load", sessionList: "tree" },
			{ layout: "classic", reason: "switch" },
			{ layout: "current", reason: "switch", sessionList: "status" },
			{ layout: "current", reason: "switch" },
		]);
	});

	test("the stored setting reads as tree only for the stored word tree, else status", () => {
		const at = (v: string | null) => ({
			getItem: () => v,
			setItem: () => {},
		});
		expect(storedSessionList(at("tree"), "u1")).toBe("tree");
		expect(storedSessionList(at("status"), "u1")).toBe("status");
		expect(storedSessionList(at("junk"), "u1")).toBe("status");
		expect(storedSessionList(at(null), null)).toBe("status");
		expect(storedSessionList(null, "u1")).toBe("status");
		store.set("agentpulse.layoutNav.sessionListMode.u9", "tree");
		expect(storedSessionList(storage, "u9")).toBe("tree");
	});

	test("changing the setting reports once as a switch, for Current only", () => {
		useUiVariantStore.setState({ viewer: "u1", variant: "current" });
		reportSessionListSwitch("tree");
		expect(calls).toEqual([{ layout: "current", reason: "switch", sessionList: "tree" }]);
		calls = [];
		useUiVariantStore.setState({ variant: "classic" });
		reportSessionListSwitch("status");
		useUiVariantStore.setState({ viewer: null, variant: "current" });
		reportSessionListSwitch("status");
		expect(calls).toEqual([]);
	});
});

describe("the switch trigger and parsing", () => {
	test("every switch reports with reason switch, and a switch counts as the last report", () => {
		reportLayoutSwitch(storage, "u1", "classic", 1_800_000_000_000);
		reportLayoutSwitch(storage, "u1", "current", 1_800_000_000_001);
		expect(calls.map((c) => c.reason)).toEqual(["switch", "switch"]);
		expect(parseLastReport(store.get("agentpulse.layoutReportedAt.u1") ?? null)).toEqual({
			at: 1_800_000_000_001,
			layout: "current",
		});
	});

	test("corrupt memory reads as never reported", () => {
		for (const raw of [null, "", "x", "123", "abc:classic", "5:sideways", ":classic"]) {
			expect(parseLastReport(raw), String(raw)).toBeNull();
		}
		expect(reasonForLoad(null, "classic", 5)).toBe("load");
	});
});
