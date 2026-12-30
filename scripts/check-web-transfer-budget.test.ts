/** AGEN-188: the per-layout transfer gates (initial load and route loads), over hand-made chunk graphs. */
import { describe, expect, test } from "bun:test";
import {
	type ChunkGraph,
	SCENARIOS,
	TRANSFER_HEADROOM,
	checkTransfer,
	chunkName,
	closure,
	measure,
} from "./check-web-transfer-budget.js";

function graph(chunks: Record<string, string>, css = "body{}"): ChunkGraph {
	const files: Record<string, Buffer> = {};
	const nameOf: Record<string, string> = {};
	for (const [file, text] of Object.entries(chunks)) {
		files[file] = Buffer.from(text);
		nameOf[file] = chunkName(file);
	}
	files["index-cssHASH12.css"] = Buffer.from(css);
	nameOf["index-cssHASH12.css"] = "index";
	return { files, nameOf };
}

const noise = (n: number) =>
	Array.from({ length: n }, (_, i) => `${(i * 2654435761) % 99991}`).join(",");

describe("closure", () => {
	const g = graph({
		"index-aaaaaa11.js": "export const a=1;",
		"Page-bbbbbb22.js": `import{x}from"./shared-cccccc33.js";import("./Lazy-dddddd44.js");`,
		"Other-eeeeee55.js": `import"./shared-cccccc33.js";`,
		"shared-cccccc33.js": "export const x=1;",
		"Lazy-dddddd44.js": "export const l=1;",
	});

	test("follows static imports, never dynamic ones, and counts a shared chunk once", () => {
		const { files, missing } = closure(g, ["Page", "Other"]);
		expect(missing).toEqual([]);
		expect(files).toEqual([
			"Other-eeeeee55.js",
			"Page-bbbbbb22.js",
			"index-aaaaaa11.js",
			"index-cssHASH12.css",
			"shared-cccccc33.js",
		]);
	});

	test("a chunk that is not in the build is reported, and its scenario has no size", () => {
		const s = { ...SCENARIOS[0]!, chunks: ["Gone"] };
		expect(measure(g, s)).toEqual({ gzip: null, missing: ["Gone"] });
	});
});

describe("checkTransfer", () => {
	const g = graph({
		"index-aaaaaa11.js": `export const a=[${noise(500)}];`,
		"Page-bbbbbb22.js": `export const b=[${noise(500)}];`,
	});
	const base = { layout: "classic", kind: "route", chunks: ["Page"], measured: 0 } as const;

	test("passes at the limit, fails over it, and a shrunk scale fails what passed", () => {
		const size = measure(g, { id: "x", ...base, maxGzip: 0 }).gzip as number;
		const at = [{ id: "x", ...base, maxGzip: size }];
		expect(checkTransfer(g, at)[0]?.ok).toBe(true);
		expect(checkTransfer(g, [{ id: "x", ...base, maxGzip: size - 1 }])[0]?.ok).toBe(false);
		expect(checkTransfer(g, at, 0.5)[0]?.ok).toBe(false);
	});

	test("a scenario naming a missing chunk fails", () => {
		const f = checkTransfer(g, [{ id: "x", ...base, chunks: ["Gone"], maxGzip: 1e9 }])[0];
		expect(f).toMatchObject({ ok: false, gzip: null, missing: ["Gone"] });
	});
});

describe("the real scenarios", () => {
	test("each layout has an initial load and every route, with the session page per tab", () => {
		const ids = SCENARIOS.map((s) => s.id);
		for (const layout of ["classic", "current"]) {
			expect(ids).toContain(`initial/${layout}`);
			expect(ids).toContain(`/ ${layout}`);
			expect(ids).toContain(`/settings ${layout}`);
			for (const tab of ["overview", "activity", "notes", "summary", "changes", "ai"])
				expect(ids).toContain(`/sessions/:id ${tab} ${layout}`);
		}
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("Classic never names a Current-only chunk, and Current always names the shell", () => {
		const currentOnly = [
			"OpenSessionsRow",
			"SessionListChrome",
			"CurrentSessionHeader",
			"SettingsIndex",
			"SessionTreePanel",
			"LayoutIntroBanner",
		];
		for (const s of SCENARIOS.filter((x) => x.layout === "classic"))
			for (const c of currentOnly) expect(s.chunks, s.id).not.toContain(c);
		for (const s of SCENARIOS.filter((x) => x.layout === "current"))
			expect(s.chunks, s.id).toContain("OpenSessionsRow");
	});

	test("every limit is positive and at most the measurement plus the stated headroom", () => {
		expect(TRANSFER_HEADROOM).toBe(0.05);
		for (const s of SCENARIOS) {
			expect(s.measured, s.id).toBeGreaterThan(0);
			expect(s.maxGzip, s.id).toBeGreaterThanOrEqual(s.measured);
			expect(s.maxGzip, s.id).toBeLessThanOrEqual(Math.ceil(s.measured * (1 + TRANSFER_HEADROOM)));
		}
	});

	test("Current costs more than Classic on the session page and never less", () => {
		for (const s of SCENARIOS.filter((x) => x.layout === "classic")) {
			const twin = SCENARIOS.find((x) => x.id === s.id.replace(/classic$/, "current"));
			expect(twin?.measured, s.id).toBeGreaterThanOrEqual(s.measured);
		}
	});
});
