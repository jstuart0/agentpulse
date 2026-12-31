import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readIntroSeen, shouldShowLayoutIntro, writeIntroSeen } from "./layoutIntro.js";
import {
	DEFAULT_UI_VARIANT,
	readCohort,
	readStoredVariant,
	resolveUiVariant,
} from "./ui-variant.js";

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

const due = { chosen: false, cohort: "existing", seen: false, defaultVariant: "current" } as const;

describe("who is shown the layout intro strip", () => {
	test("an existing viewer who never chose, and hasn't dismissed it: shown", () => {
		expect(shouldShowLayoutIntro(due)).toBe(true);
	});
	test("a fresh viewer: no strip", () => {
		expect(shouldShowLayoutIntro({ ...due, cohort: "fresh" })).toBe(false);
	});
	test("a viewer with a stored choice: no strip", () => {
		expect(shouldShowLayoutIntro({ ...due, chosen: true })).toBe(false);
	});
	test("after dismissal: no strip", () => {
		expect(shouldShowLayoutIntro({ ...due, seen: true })).toBe(false);
	});
	test("the default is Current in this release", () => {
		expect(DEFAULT_UI_VARIANT).toBe("current");
	});
});

describe("the flip, through the real resolver", () => {
	const resolve = (s: FakeStorage) =>
		resolveUiVariant({ stored: readStoredVariant(s, "anon"), cohort: readCohort(s, "anon") });

	test("an existing viewer with no stored choice gets Current and the strip", () => {
		const s = new FakeStorage();
		s.setItem("agentpulse.layoutCohort.anon", "existing");
		const r = resolve(s);
		expect(r.variant).toBe("current");
		expect(
			shouldShowLayoutIntro({
				...r,
				seen: readIntroSeen(s, "anon"),
				defaultVariant: DEFAULT_UI_VARIANT,
			}),
		).toBe(true);
	});

	test("a stored Classic choice survives the flip, with no strip", () => {
		const s = new FakeStorage();
		s.setItem("agentpulse.layoutCohort.anon", "existing");
		s.setItem("agentpulse.uiVariant.anon", "classic");
		const r = resolve(s);
		expect(r).toEqual({ variant: "classic", chosen: true, cohort: "existing" });
		expect(shouldShowLayoutIntro({ ...r, seen: false, defaultVariant: DEFAULT_UI_VARIANT })).toBe(
			false,
		);
	});

	test("a corrupt or missing marker reads as fresh: Current, no strip", () => {
		for (const marker of [null, "garbage", ""]) {
			const s = new FakeStorage();
			if (marker !== null) s.setItem("agentpulse.layoutCohort.anon", marker);
			const r = resolve(s);
			expect(r.cohort).toBe("fresh");
			expect(r.variant).toBe("current");
			expect(shouldShowLayoutIntro({ ...r, seen: false, defaultVariant: DEFAULT_UI_VARIANT })).toBe(
				false,
			);
		}
	});
});

describe("the dismissal", () => {
	test("is kept per viewer", () => {
		const s = new FakeStorage();
		expect(writeIntroSeen(s, "u1")).toBe(true);
		expect(readIntroSeen(s, "u1")).toBe(true);
		expect(readIntroSeen(s, "u2")).toBe(false);
		expect(s.getItem("agentpulse.layoutIntroSeen.u1")).toBe("1");
	});
	test("storage that refuses: says so, reads as not seen", () => {
		const broken = {
			getItem: () => {
				throw new Error("no");
			},
			setItem: () => {
				throw new Error("no");
			},
			key: () => null,
			length: 0,
		};
		expect(writeIntroSeen(broken, "u1")).toBe(false);
		expect(readIntroSeen(broken, "u1")).toBe(false);
		expect(writeIntroSeen(null, "u1")).toBe(false);
	});
});

describe("the boot decides introPending", () => {
	const fake = new FakeStorage();
	let originalStorage: PropertyDescriptor | undefined;
	let originalWindow: PropertyDescriptor | undefined;
	beforeAll(() => {
		originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
		Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true });
		Object.defineProperty(globalThis, "window", {
			value: { addEventListener: () => {}, removeEventListener: () => {} },
			configurable: true,
		});
	});
	afterAll(() => {
		for (const [k, d] of [
			["localStorage", originalStorage],
			["window", originalWindow],
		] as const) {
			if (d) Object.defineProperty(globalThis, k, d);
			else Reflect.deleteProperty(globalThis, k);
		}
	});
	beforeEach(() => fake.data.clear());

	async function boot(userId: string) {
		const { startLayoutBoot } = await import("./layoutBoot.js");
		const { useUiVariantStore, resetUiVariantStoreForTests } = await import(
			"../stores/ui-variant-store.js"
		);
		resetUiVariantStoreForTests();
		const stop = startLayoutBoot(userId);
		const state = useUiVariantStore.getState();
		stop();
		return { state, store: useUiVariantStore };
	}

	test("an existing viewer is pending; choosing a layout clears it", async () => {
		fake.setItem("agentpulse.layoutCohort.u1", "existing");
		const { state, store } = await boot("u1");
		expect(state.introPending).toBe(true);
		store.getState().choose("classic");
		expect(store.getState().introPending).toBe(false);
	});

	test("a dismissed strip stays dismissed", async () => {
		fake.setItem("agentpulse.layoutCohort.u1", "existing");
		fake.setItem("agentpulse.layoutIntroSeen.u1", "1");
		expect((await boot("u1")).state.introPending).toBe(false);
	});

	test("a stored classic choice or a fresh marker: no strip", async () => {
		fake.setItem("agentpulse.layoutCohort.u2", "existing");
		fake.setItem("agentpulse.uiVariant.u2", "classic");
		expect((await boot("u2")).state.introPending).toBe(false);
		fake.setItem("agentpulse.layoutCohort.u3", "fresh");
		expect((await boot("u3")).state.introPending).toBe(false);
	});

	test("a storage getter that throws still registers the storage listener", async () => {
		const added: string[] = [];
		Object.defineProperty(globalThis, "window", {
			value: { addEventListener: (t: string) => added.push(t), removeEventListener: () => {} },
			configurable: true,
		});
		Object.defineProperty(globalThis, "localStorage", {
			get() {
				throw new Error("blocked");
			},
			configurable: true,
		});
		try {
			const { startLayoutBoot } = await import("./layoutBoot.js");
			const { resetUiVariantStoreForTests } = await import("../stores/ui-variant-store.js");
			resetUiVariantStoreForTests();
			const stop = startLayoutBoot("u9");
			expect(added).toContain("storage");
			stop();
		} finally {
			Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true });
		}
	});
});
