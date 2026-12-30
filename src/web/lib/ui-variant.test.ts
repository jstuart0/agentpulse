import { afterEach, describe, expect, test } from "bun:test";
import {
	DEFAULT_UI_VARIANT,
	ensureCohortMarker,
	isPreexistingPreferenceKey,
	readCohort,
	readStoredVariant,
	resolveUiVariant,
	viewerKey,
	writeStoredVariant,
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
const brokenStorage = {
	get length(): number {
		throw new Error("denied");
	},
	key() {
		throw new Error("denied");
	},
	getItem() {
		throw new Error("denied");
	},
	setItem() {
		throw new Error("denied");
	},
};

describe("resolveUiVariant", () => {
	test("no prefs: the default (Classic in this phase), not chosen, fresh", () => {
		const s = new FakeStorage();
		const r = resolveUiVariant({
			stored: readStoredVariant(s, "anon"),
			cohort: readCohort(s, "anon"),
		});
		expect(r).toEqual({ variant: DEFAULT_UI_VARIANT, chosen: false, cohort: "fresh" });
		expect(DEFAULT_UI_VARIANT).toBe("classic");
	});

	test("a stored choice wins over the default, whatever the cohort", () => {
		const s = new FakeStorage();
		writeStoredVariant(s, "anon", "current");
		s.setItem("agentpulse.layoutCohort.anon", "existing");
		expect(
			resolveUiVariant({ stored: readStoredVariant(s, "anon"), cohort: readCohort(s, "anon") }),
		).toEqual({ variant: "current", chosen: true, cohort: "existing" });
	});

	test("a corrupt stored value reads as no choice", () => {
		const s = new FakeStorage();
		s.setItem("agentpulse.uiVariant.anon", "sideways");
		expect(readStoredVariant(s, "anon")).toBeNull();
		expect(resolveUiVariant({ stored: null, cohort: "fresh" }).chosen).toBe(false);
	});

	test("unavailable storage: no choice, fresh, nothing written, nothing thrown", () => {
		expect(readStoredVariant(brokenStorage, "anon")).toBeNull();
		expect(readCohort(brokenStorage, "anon")).toBe("fresh");
		expect(writeStoredVariant(brokenStorage, "anon", "classic")).toBe(false);
		expect(ensureCohortMarker(brokenStorage, "anon", true)).toBe("fresh");
		expect(ensureCohortMarker(null, "anon", true)).toBe("fresh");
	});

	test("the choice is per viewer, and a dot in an id can't reach another viewer's keys", () => {
		const s = new FakeStorage();
		writeStoredVariant(s, viewerKey("u1"), "current");
		expect(readStoredVariant(s, viewerKey("u1"))).toBe("current");
		expect(readStoredVariant(s, viewerKey("u2"))).toBeNull();
		expect(readStoredVariant(s, viewerKey(null))).toBeNull();
		expect(viewerKey("a.b")).not.toContain(".");
	});
});

describe("the cohort marker", () => {
	test("written once, only when absent; a later call with a different snapshot doesn't rewrite it", () => {
		const s = new FakeStorage();
		expect(ensureCohortMarker(s, "anon", false)).toBe("fresh");
		expect(ensureCohortMarker(s, "anon", true)).toBe("fresh");
		expect(s.getItem("agentpulse.layoutCohort.anon")).toBe("fresh");
	});

	test("a corrupt marker reads as fresh and is not rewritten", () => {
		const s = new FakeStorage();
		s.setItem("agentpulse.layoutCohort.anon", "garbage");
		expect(ensureCohortMarker(s, "anon", true)).toBe("fresh");
		expect(s.getItem("agentpulse.layoutCohort.anon")).toBe("garbage");
	});

	test("the snapshot module's rule equals the resolver module's, over every key either names", async () => {
		const { isPreexistingKey } = await import("./storage-snapshot.js");
		for (const key of [
			"agentpulse.openTabs",
			"agentpulse.openTabs.u1",
			"agentpulse.dashboard.host.u1",
			"agentpulse.promptDraft.index.anon",
			"agentpulse-theme",
			"agentpulse.uiVariant.anon",
			"agentpulse.uiVariantX",
			"agentpulse.layoutIntroSeen.anon",
			"agentpulse.layoutReportedAt.u1",
			"agentpulse.layoutCohort.u1",
			"other.key",
			"",
		]) {
			expect({ key, same: isPreexistingKey(key) }).toEqual({
				key,
				same: isPreexistingPreferenceKey(key),
			});
		}
	});

	test("which keys count as pre-existing preferences", () => {
		for (const key of [
			"agentpulse.openTabs",
			"agentpulse.dashboard.host.u1",
			"agentpulse.openTabs.u1",
		]) {
			expect(isPreexistingPreferenceKey(key), key).toBe(true);
		}
		for (const key of [
			"agentpulse-theme",
			"agentpulse.uiVariant.anon",
			"agentpulse.layoutIntroSeen.anon",
			"agentpulse.layoutReportedAt.u1",
			"agentpulse.layoutCohort.u1",
			"other.key",
		]) {
			expect(isPreexistingPreferenceKey(key), key).toBe(false);
		}
	});
});

describe("startup, through the real snapshot module", () => {
	const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	afterEach(() => {
		if (original) Object.defineProperty(globalThis, "localStorage", original);
		else Reflect.deleteProperty(globalThis, "localStorage");
	});
	let n = 0;

	/** One page load: the snapshot is taken at import, then the "app" writes what it writes and the marker is ensured. */
	async function pageLoad(storage: FakeStorage, appWrites: Record<string, string> = {}) {
		Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
		const snapshot = await import(`./storage-snapshot.js?load=${++n}`);
		for (const [k, v] of Object.entries(appWrites)) storage.setItem(k, v);
		return ensureCohortMarker(storage, "anon", snapshot.hadPreexistingPreferences === true);
	}

	test("a fresh browser: startup writes the theme, marker is fresh", async () => {
		const s = new FakeStorage();
		expect(await pageLoad(s, { "agentpulse-theme": "dark" })).toBe("fresh");
	});

	test("a fresh browser that opens a session (openTabs) and reloads keeps the marker fresh", async () => {
		const s = new FakeStorage();
		expect(await pageLoad(s, { "agentpulse-theme": "dark" })).toBe("fresh");
		s.setItem("agentpulse.openTabs", '["a"]');
		expect(await pageLoad(s)).toBe("fresh");
		expect(s.getItem("agentpulse.layoutCohort.anon")).toBe("fresh");
	});

	test("a browser with only agentpulse-theme is fresh", async () => {
		const s = new FakeStorage();
		s.setItem("agentpulse-theme", "light");
		expect(await pageLoad(s)).toBe("fresh");
	});

	test("openTabs or dashboard.* before the first switch build gives existing", async () => {
		for (const key of ["agentpulse.openTabs", "agentpulse.dashboard.host.u1"]) {
			const s = new FakeStorage();
			s.setItem(key, "x");
			expect({ key, cohort: await pageLoad(s) }).toEqual({ key, cohort: "existing" });
		}
	});

	test("storage that throws on read: snapshot is null, no marker, fresh", async () => {
		Object.defineProperty(globalThis, "localStorage", { value: brokenStorage, configurable: true });
		const snapshot = await import(`./storage-snapshot.js?load=${++n}`);
		expect(snapshot.hadPreexistingPreferences).toBeNull();
		expect(
			ensureCohortMarker(brokenStorage, "anon", snapshot.hadPreexistingPreferences === true),
		).toBe("fresh");
	});
});
