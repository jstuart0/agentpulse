#!/usr/bin/env bun
/**
 * AGEN-188: what a person downloads per layout, not just per chunk.
 *
 *   bun run build && bun scripts/check-web-transfer-budget.ts
 *   bun scripts/check-web-transfer-budget.ts --scale 0.5     # self-test: must exit non-zero
 *   bun scripts/check-web-transfer-budget.ts --dir <assets>  # check another build's assets
 *   bun scripts/check-web-transfer-budget.ts --print         # print measured sizes (to set limits)
 *
 * A scenario is a set of lazy chunks a page loads at boot (the entry, the stylesheet and each chunk's static
 * imports always come with them; a chunk's own dynamic imports do not). The size is the gzip total of the
 * distinct files that set pulls in, so a chunk shared by two roots counts once, the way the browser caches it.
 * The graph is read from the built output (`from"./X.js"` and `import"./X.js"`), so it needs no Vite manifest and
 * is a pure function of the files: the same build gives the same numbers.
 *
 * Limits are measured plus about 5%. A Classic scenario that grows is a regression for people who didn't ask for
 * anything; a Current scenario that grows past its limit is a cost of the new layout someone must accept.
 *
 * The lazy sets below mirror the seams: Layout (OpenSessionsRow, the session list), the session page's tabs, and
 * Settings' section index. They are deliberately explicit; a renamed chunk fails as "missing" instead of passing.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export interface Scenario {
	id: string;
	layout: "classic" | "current";
	/** What the person opens: the initial load, or a route (and tab). */
	kind: "initial" | "route";
	/** Lazy chunks loaded at boot of that page, beside the entry. */
	chunks: string[];
	/** The largest gzip total, in bytes. */
	maxGzip: number;
	/** What the build measured when the limit was set. */
	measured: number;
}

/** The most a limit may sit above what was measured. */
export const TRANSFER_HEADROOM = 0.05;

/** Loaded by every page of either layout once the app is showing (the layout's boot work). */
const BOOT = ["layoutBoot"];
/** The Current layout's shell on any page: the pinned row of open sessions. */
const CURRENT_SHELL = ["OpenSessionsRow", "PageShell"];
/** The Current layout beside a session page: the session list and the Current header. */
const CURRENT_SESSION = ["SessionListChrome", "CurrentSessionHeader"];
const SESSION_PAGE = ["SessionDetailPage"];

const RAW: Omit<Scenario, "maxGzip" | "measured">[] = [
	{ id: "initial/classic", layout: "classic", kind: "initial", chunks: [...BOOT] },
	{
		id: "initial/current",
		layout: "current",
		kind: "initial",
		chunks: [...BOOT, "OpenSessionsRow"],
	},
	{ id: "/ classic", layout: "classic", kind: "route", chunks: [...BOOT, "DashboardPage"] },
	{
		id: "/ current",
		layout: "current",
		kind: "route",
		chunks: [...BOOT, ...CURRENT_SHELL, "DashboardPage"],
	},
	...(["overview", "activity", "notes"] as const).flatMap((tab) => sessionTab(tab, [])),
	...sessionTab("summary", ["SessionSummaryTab"]),
	...sessionTab("changes", ["SessionChangesTab"]),
	...sessionTab("ai", ["AiPanel"]),
	{ id: "/settings classic", layout: "classic", kind: "route", chunks: [...BOOT, "SettingsPage"] },
	{
		id: "/settings current",
		layout: "current",
		kind: "route",
		chunks: [...BOOT, ...CURRENT_SHELL, "SettingsPage", "SettingsIndex"],
	},
];

/** [measured, limit] gzip bytes per scenario; a limit is the measurement plus under 5% (rounded down to 100). */
const LIMITS: Record<string, [number, number]> = {
	"initial/classic": [138805, 145700],
	"initial/current": [140325, 147300],
	"/ classic": [193631, 203300],
	"/ current": [195151, 204900],
	"/sessions/:id overview classic": [254843, 267500],
	"/sessions/:id overview current": [272270, 285800],
	"/sessions/:id activity classic": [254843, 267500],
	"/sessions/:id activity current": [272270, 285800],
	"/sessions/:id notes classic": [254843, 267500],
	"/sessions/:id notes current": [272270, 285800],
	"/sessions/:id summary classic": [267425, 280700],
	"/sessions/:id summary current": [284852, 299000],
	"/sessions/:id changes classic": [263218, 276300],
	"/sessions/:id changes current": [280645, 294600],
	"/sessions/:id ai classic": [262405, 275500],
	"/sessions/:id ai current": [279832, 293800],
	"/settings classic": [217715, 228600],
	"/settings current": [220234, 231200],
};

export const SCENARIOS: Scenario[] = RAW.map((s) => {
	const [measured, maxGzip] = LIMITS[s.id] ?? [0, 0];
	return { ...s, measured, maxGzip };
});

function sessionTab(tab: string, extra: string[]): Omit<Scenario, "maxGzip" | "measured">[] {
	return [
		{
			id: `/sessions/:id ${tab} classic`,
			layout: "classic",
			kind: "route",
			chunks: [...BOOT, ...SESSION_PAGE, ...extra],
		},
		{
			id: `/sessions/:id ${tab} current`,
			layout: "current",
			kind: "route",
			chunks: [...BOOT, ...CURRENT_SHELL, ...SESSION_PAGE, ...CURRENT_SESSION, ...extra],
		},
	];
}

/** Chunk files by name (the content hash stripped), and the static imports of each. */
export interface ChunkGraph {
	files: Record<string, Buffer>;
	/** Chunk name by file name. */
	nameOf: Record<string, string>;
}

const STATIC_IMPORT = /(?:\bfrom|\bimport)\s*"\.\/([^"]+\.js)"/g;
const HASH = /-[\w-]{6,}\.js$/;

export function chunkName(file: string): string {
	return file.replace(HASH, "");
}

export function loadGraph(dir: string): ChunkGraph {
	const files: Record<string, Buffer> = {};
	const nameOf: Record<string, string> = {};
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".js") || f.endsWith(".css"))) {
		files[file] = readFileSync(join(dir, file));
		nameOf[file] = file.endsWith(".css") ? file.replace(/-[\w-]{6,}\.css$/, "") : chunkName(file);
	}
	return { files, nameOf };
}

/** The distinct files a set of chunk names pulls in: the entry, the stylesheet, and the static closure of each. */
export function closure(
	graph: ChunkGraph,
	chunks: string[],
): { files: string[]; missing: string[] } {
	const byName = new Map<string, string>();
	for (const [file, name] of Object.entries(graph.nameOf)) {
		if (file.endsWith(".css")) continue;
		// A name can match more than one file only in a hand-made fixture; the larger one stands.
		const seen = byName.get(name);
		if (!seen || (graph.files[file]?.length ?? 0) > (graph.files[seen]?.length ?? 0))
			byName.set(name, file);
	}
	const missing: string[] = [];
	const roots: string[] = [];
	for (const name of ["index", ...chunks]) {
		const file = byName.get(name);
		if (file) roots.push(file);
		else missing.push(name);
	}
	const seen = new Set<string>();
	const stack = [...roots];
	for (const file of Object.keys(graph.files))
		if (file.endsWith(".css") && graph.nameOf[file] === "index") stack.push(file);
	while (stack.length) {
		const file = stack.pop() as string;
		if (seen.has(file)) continue;
		seen.add(file);
		if (!file.endsWith(".js")) continue;
		const text = graph.files[file]?.toString("utf8") ?? "";
		for (const m of text.matchAll(STATIC_IMPORT)) {
			const target = m[1] as string;
			if (graph.files[target]) stack.push(target);
		}
	}
	return { files: [...seen].sort(), missing };
}

export interface TransferFinding {
	id: string;
	gzip: number | null;
	max: number;
	ok: boolean;
	missing: string[];
}

export function measure(
	graph: ChunkGraph,
	scenario: Scenario,
): { gzip: number | null; missing: string[] } {
	const { files, missing } = closure(graph, scenario.chunks);
	if (missing.length) return { gzip: null, missing };
	let total = 0;
	for (const file of files) total += gzipSync(graph.files[file] as Buffer).length;
	return { gzip: total, missing };
}

/** A missing chunk fails: a renamed chunk must not silently shrink a scenario. `scale` shrinks every limit. */
export function checkTransfer(
	graph: ChunkGraph,
	scenarios: Scenario[] = SCENARIOS,
	scale = 1,
): TransferFinding[] {
	return scenarios.map((s) => {
		const { gzip, missing } = measure(graph, s);
		const max = Math.floor(s.maxGzip * scale);
		return { id: s.id, gzip, max, ok: gzip !== null && gzip <= max, missing };
	});
}

export function main(argv: string[] = process.argv.slice(2)): number {
	const option = (name: string): string | null => {
		const at = argv.indexOf(name);
		return at >= 0 ? (argv[at + 1] ?? null) : null;
	};
	const scale = Number(option("--scale") ?? 1);
	const dir = option("--dir") ?? join(import.meta.dir, "..", "dist", "web", "assets");
	let graph: ChunkGraph;
	try {
		graph = loadGraph(dir);
	} catch {
		console.error(`No build at ${dir}. Run bun run build first.`);
		return 2;
	}
	if (argv.includes("--print")) {
		for (const s of SCENARIOS) console.log(`${s.id}: ${measure(graph, s).gzip}`);
		return 0;
	}
	let failed = false;
	for (const f of checkTransfer(graph, SCENARIOS, scale)) {
		const what = f.gzip === null ? `missing ${f.missing.join(", ")}` : `${f.gzip} gzip bytes`;
		console.log(`${f.ok ? "ok  " : "FAIL"} ${f.id}: ${what} (limit ${f.max})`);
		failed ||= !f.ok;
	}
	return failed ? 1 : 0;
}

if (import.meta.main) process.exit(main());
