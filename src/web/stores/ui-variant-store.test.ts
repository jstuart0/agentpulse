import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

class FakeStorage {
	readonly data = new Map<string, string>();
	get length() {
		return this.data.size;
	}
	key(i: number) {
		return [...this.data.keys()][i] ?? null;
	}
	getItem(k: string) {
		return this.data.get(k) ?? null;
	}
	setItem(k: string, v: string) {
		this.data.set(k, v);
	}
}
const fake = new FakeStorage();
let original: PropertyDescriptor | undefined;
beforeAll(() => {
	original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true });
});
afterAll(() => {
	if (original) Object.defineProperty(globalThis, "localStorage", original);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

const { useUiVariantStore, resetUiVariantStoreForTests } = await import("./ui-variant-store.js");

beforeEach(() => {
	fake.data.clear();
	resetUiVariantStoreForTests();
});

describe("the variant store", () => {
	test("no prefs: Classic by default, not chosen; the marker is written once the viewer is adopted", () => {
		useUiVariantStore.getState().adopt(null);
		const s = useUiVariantStore.getState();
		expect([s.viewer, s.variant, s.chosen]).toEqual(["anon", "classic", false]);
		expect(fake.getItem("agentpulse.layoutCohort.anon")).toMatch(/^(fresh|existing)$/);
	});

	test("a switch persists per viewer and survives a reload", () => {
		useUiVariantStore.getState().adopt("u1");
		expect(useUiVariantStore.getState().choose("current")).toBe(true);
		expect(fake.getItem("agentpulse.uiVariant.u1")).toBe("current");
		resetUiVariantStoreForTests();
		useUiVariantStore.getState().adopt("u1");
		expect(useUiVariantStore.getState().variant).toBe("current");
		useUiVariantStore.getState().adopt("u2");
		expect(useUiVariantStore.getState().variant).toBe("classic");
	});

	test("a change made by another tab shows after refresh", () => {
		useUiVariantStore.getState().adopt("u1");
		fake.setItem("agentpulse.uiVariant.u1", "current");
		useUiVariantStore.getState().refresh();
		expect(useUiVariantStore.getState().variant).toBe("current");
		fake.setItem("agentpulse.uiVariant.u1", "garbage");
		useUiVariantStore.getState().refresh();
		expect(useUiVariantStore.getState().variant).toBe("classic");
	});

	test("choosing before a viewer is known does nothing", () => {
		expect(useUiVariantStore.getState().choose("current")).toBe(false);
		expect(useUiVariantStore.getState().variant).toBe("classic");
	});

	test("storage that refuses a write: the choice holds in memory and choose says so", () => {
		useUiVariantStore.getState().adopt("u1");
		const real = fake.setItem.bind(fake);
		fake.setItem = () => {
			throw new Error("quota");
		};
		try {
			expect(useUiVariantStore.getState().choose("current")).toBe(false);
			expect(useUiVariantStore.getState().variant).toBe("current");
		} finally {
			fake.setItem = real;
		}
	});
});
