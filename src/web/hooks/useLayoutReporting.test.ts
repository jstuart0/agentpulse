import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { resetLayoutReportForTests } from "../lib/layout-report.js";
import { resetUiVariantStoreForTests, useUiVariantStore } from "../stores/ui-variant-store.js";
import { useUserStore } from "../stores/user-store.js";
import { flush, installDomStubs, removeDomStubs, renderHook } from "../test-utils/render-hook.js";
import { useLayoutReporting } from "./useLayoutReporting.js";

const map = new Map<string, string>();
const fake = {
	getItem: (k: string) => map.get(k) ?? null,
	setItem: (k: string, v: string) => void map.set(k, v),
	removeItem: (k: string) => void map.delete(k),
	key: (i: number) => [...map.keys()][i] ?? null,
	get length() {
		return map.size;
	},
};
let original: PropertyDescriptor | undefined;
let calls: Array<{ layout: string; reason: string; sessionList?: string }> = [];
const realFetch = globalThis.fetch;
const userBefore = useUserStore.getState();

beforeAll(() => {
	original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true });
	installDomStubs();
});
afterAll(() => {
	removeDomStubs();
	if (original) Object.defineProperty(globalThis, "localStorage", original);
	else Reflect.deleteProperty(globalThis, "localStorage");
});
beforeEach(() => {
	map.clear();
	calls = [];
	resetLayoutReportForTests();
	resetUiVariantStoreForTests();
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/ui-layout")) calls.push(JSON.parse(String(init?.body)));
		return new Response("{}", { status: 200 });
	}) as unknown as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	useUserStore.setState(userBefore, true);
});

describe("useLayoutReporting", () => {
	test("reports the effective layout once the app is ready and the viewer is known, not before", async () => {
		const h = renderHook((ready: boolean) => useLayoutReporting(ready), false as boolean);
		await h.render(false);
		useUserStore.setState({ loaded: true, userId: "u1" });
		await h.render(false);
		await flush(40);
		expect(calls).toEqual([]);
		await h.render(true);
		await flush(40);
		expect(calls).toEqual([{ layout: "current", reason: "load", sessionList: "status" }]);
		expect(useUiVariantStore.getState().viewer).toBe("u1");
		await h.unmount();
	});

	test("a switch made elsewhere in this tab is not a second load report", async () => {
		useUserStore.setState({ loaded: true, userId: "u1" });
		const h = renderHook((ready: boolean) => useLayoutReporting(ready), false as boolean);
		await h.render(true);
		await flush(40);
		useUiVariantStore.getState().choose("classic");
		await h.render(true);
		await flush(40);
		expect(calls).toHaveLength(1);
		await h.unmount();
	});
});
