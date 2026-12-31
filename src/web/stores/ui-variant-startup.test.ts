/**
 * The cohort marker is decided by what the browser held BEFORE the page loaded (`storage-snapshot.ts`, imported
 * first in main.tsx), then written once when the viewer is adopted. Bun shares one module registry across a test
 * run, so a case that needs a different snapshot can't re-import the module in-process (the store's own import of
 * the snapshot stays cached). Each case therefore runs in a fresh `bun` process with a fake `localStorage` filled
 * in BEFORE the first import, which is exactly the order a real page load has.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dir, "..");

interface Outcome {
	marker: string | null;
	cohort: string;
	variant: string;
	before: string;
	storage: Record<string, string>;
}

function startup(initial: Record<string, string>, viewer: string | null): Outcome {
	const script = `
		const data = new Map(Object.entries(${JSON.stringify(initial)}));
		globalThis.localStorage = {
			get length() { return data.size; },
			key: (i) => [...data.keys()][i] ?? null,
			getItem: (k) => data.get(k) ?? null,
			setItem: (k, v) => void data.set(k, String(v)),
		};
		await import(${JSON.stringify(join(WEB, "lib/storage-snapshot.ts"))});
		const { useUiVariantStore } = await import(${JSON.stringify(join(WEB, "stores/ui-variant-store.ts"))});
		const before = useUiVariantStore.getState().variant;
		useUiVariantStore.getState().adopt(${JSON.stringify(viewer)});
		const s = useUiVariantStore.getState();
		const key = "agentpulse.layoutCohort." + (s.viewer ?? "");
		console.log(JSON.stringify({ marker: data.get(key) ?? null, cohort: s.cohort, variant: s.variant, before, storage: Object.fromEntries(data) }));
	`;
	const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: WEB });
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
	return JSON.parse(run.stdout.toString().trim().split("\n").pop() ?? "");
}

describe("the cohort marker through the real startup order", () => {
	test("a browser holding agentpulse.openTabs before the page loaded: adopt writes `existing`", () => {
		const out = startup({ "agentpulse.openTabs": "[]" }, null);
		expect(out.marker).toBe("existing");
		expect(out.cohort).toBe("existing");
		expect(out.variant).toBe("current");
	});

	test("a browser holding only the theme (App writes it at startup) is `fresh`", () => {
		const out = startup({ "agentpulse-theme": "dark" }, null);
		expect(out.marker).toBe("fresh");
		expect(out.cohort).toBe("fresh");
	});

	test("an empty browser is `fresh`", () => {
		expect(startup({}, "u1").marker).toBe("fresh");
	});

	test("a corrupt marker on a browser that does have prefs reads as fresh and is not rewritten", () => {
		const out = startup(
			{ "agentpulse.openTabs": "[]", "agentpulse.layoutCohort.anon": "banana" },
			null,
		);
		expect(out.cohort).toBe("fresh");
		expect(out.storage["agentpulse.layoutCohort.anon"]).toBe("banana");
	});

	test("an existing marker is never rewritten by a later snapshot", () => {
		const out = startup(
			{ "agentpulse.openTabs": "[]", "agentpulse.layoutCohort.anon": "fresh" },
			null,
		);
		expect(out.marker).toBe("fresh");
		expect(out.cohort).toBe("fresh");
	});

	test("the rollout's own keys alone don't make a browser existing", () => {
		const out = startup({ "agentpulse.uiVariant.anon": "current" }, null);
		expect(out.marker).toBe("fresh");
		expect(out.variant).toBe("current");
	});
});

describe("the last-layout hint (no flash of Current for a stored Classic viewer)", () => {
	test("a stored hint of classic is the state before adopt", () => {
		const out = startup({ "agentpulse.uiVariant.last": "classic" }, "u1");
		expect(out.before).toBe("classic");
	});

	test("no hint: Current before adopt", () => {
		expect(startup({}, "u1").before).toBe("current");
		expect(startup({ "agentpulse.uiVariant.last": "banana" }, "u1").before).toBe("current");
	});

	test("a different viewer's own choice wins after adopt, and the hint follows it", () => {
		const out = startup(
			{
				"agentpulse.uiVariant.last": "classic",
				"agentpulse.uiVariant.u2": "current",
				"agentpulse.uiVariant.u1": "classic",
			},
			"u2",
		);
		expect(out.before).toBe("classic");
		expect(out.variant).toBe("current");
		expect(out.storage["agentpulse.uiVariant.last"]).toBe("current");
	});

	test("the hint alone doesn't make a browser existing", () => {
		const out = startup({ "agentpulse.uiVariant.last": "classic" }, null);
		expect(out.marker).toBe("fresh");
	});
});

describe("main.tsx takes the snapshot first", () => {
	test("its first import is ./lib/storage-snapshot.js (a source-text check)", () => {
		const source = readFileSync(join(WEB, "main.tsx"), "utf8");
		const firstImport = source
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.startsWith("import "));
		expect(firstImport).toBe('import "./lib/storage-snapshot.js";');
	});

	test("the check catches a reorder (positive control)", () => {
		const reordered = 'import { App } from "./App.js";\nimport "./lib/storage-snapshot.js";';
		const first = reordered.split("\n").find((l) => l.startsWith("import "));
		expect(first).not.toBe('import "./lib/storage-snapshot.js";');
	});
});
