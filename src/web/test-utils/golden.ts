/**
 * Golden markup for the Classic layout (UI usability campaign, Phase 0.2).
 *
 * `renderToStaticMarkup` of a page or view component, with a frozen clock, fixed data and a stubbed
 * browser, compared with a file in `goldens/`. A later phase changes Classic only through an entry in
 * `classic-deltas.ts`; `UPDATE_GOLDENS=1 bun test <file>` rewrites the baseline (Phase 0 only).
 *
 * Why not whole pages everywhere: most pages load their data in effects, which a static render never
 * runs, so they would render their loading state. Where a page draws its content from a view
 * component that takes the data as props, the golden renders that component with seeded data, and
 * the test says so.
 */
import { afterAll, beforeAll, setSystemTime } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectedClassicMarkup } from "./classic-deltas.js";

export const FROZEN_NOW = "2026-12-30T12:00:00.000Z";
const GOLDEN_DIR = join(import.meta.dir, "goldens");
/** The repository root: bundler-resolved asset URLs embed it, and it differs on every machine. */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

type Stubbed = Record<string, unknown>;
const STUBS = ["window", "document", "localStorage", "sessionStorage"] as const;

function memoryStorage(initial: Record<string, string> = {}): Storage {
	const data = new Map(Object.entries(initial));
	return {
		get length() {
			return data.size;
		},
		clear: () => data.clear(),
		getItem: (k) => data.get(k) ?? null,
		key: (i) => [...data.keys()][i] ?? null,
		removeItem: (k) => void data.delete(k),
		setItem: (k, v) => void data.set(k, String(v)),
	};
}

/** Freezes the clock and stubs the few browser globals a static render reads; undone in afterAll. */
export function installGoldenEnvironment(): void {
	const g = globalThis as unknown as Stubbed;
	const saved = new Map<string, { had: boolean; value: unknown }>();
	let savedTz: string | undefined;
	beforeAll(() => {
		savedTz = process.env.TZ;
		process.env.TZ = "UTC";
		setSystemTime(new Date(FROZEN_NOW));
		for (const key of STUBS) saved.set(key, { had: key in g, value: g[key] });
		const local = memoryStorage();
		g.localStorage = local;
		g.sessionStorage = memoryStorage();
		g.document = {
			documentElement: { classList: { contains: () => true, toggle: () => {} }, dataset: {} },
			body: {},
			hidden: false,
			addEventListener: () => {},
			removeEventListener: () => {},
		};
		g.window = {
			location: { origin: "https://agentpulse.example", pathname: "/", search: "", hash: "" },
			localStorage: local,
			matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
			addEventListener: () => {},
			removeEventListener: () => {},
		};
	});
	afterAll(() => {
		setSystemTime();
		if (savedTz === undefined) {
			Reflect.deleteProperty(process.env, "TZ");
		} else process.env.TZ = savedTz;
		for (const key of STUBS) {
			const was = saved.get(key);
			if (!was) continue;
			if (was.had) g[key] = was.value;
			else delete g[key];
		}
	});
}

/** One element per line so a failing diff points at the markup that moved; the repository root is `<root>`, so a golden is the same on every machine. */
export function readable(html: string): string {
	return `${html.replaceAll(REPO_ROOT, "<root>").replace(/></g, ">\n<")}\n`;
}

export function goldenPath(name: string): string {
	return join(GOLDEN_DIR, `${name}.html`);
}

export function readBaseline(name: string): string {
	return readFileSync(goldenPath(name), "utf8");
}

/**
 * The text a Classic render must equal: the baseline plus the deltas registered for it.
 * Returns the actual text when it matches, so the caller can `expect(...).toBe(...)`.
 */
export function classicExpectation(name: string): string {
	return expectedClassicMarkup(name, readBaseline(name));
}

/** Writes the golden when asked to (and when it doesn't exist yet in an update run); otherwise nothing. */
export function maybeWriteGolden(name: string, html: string): void {
	if (process.env.UPDATE_GOLDENS !== "1") return;
	const path = goldenPath(name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, html);
}

export function hasGolden(name: string): boolean {
	return existsSync(goldenPath(name));
}
