#!/usr/bin/env bun
/**
 * Architecture guard (UI usability campaign): the Current layout's modules and the Classic layout's modules stay
 * apart in the import graph, so a person on one layout never downloads the other's code.
 *
 *  - A module under a `current/` directory is Current-only. No file outside a `current/` directory may import it
 *    statically (`import`/`export ... from`); the seam loads it with `import()` (lazy chunk).
 *  - A module under a `classic/` directory is Classic-only. No `current/` module may import it, statically or not.
 *  - A Classic-only module may not import a Current-only one.
 *  - Named exclusions (EXCLUSIONS) are proved from the entry point: the Current header is not in the static
 *    closure of `main.tsx` (so it cannot be in the first load), and the Classic filter row is not reachable from
 *    any Current module.
 *  - Both sets must be non-empty: a layout split that matches no files proves nothing.
 *
 * `--root <dir>` points it at another tree (used by this guard's own test).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export interface GraphViolation {
	rule: string;
	file: string;
	detail: string;
}

/** Modules named on purpose: if one moves, this guard fails loudly instead of silently proving nothing. */
export const EXCLUSIONS = {
	currentOnly: "components/session-detail/current/CurrentSessionHeader.tsx",
	classicOnly: "components/session-detail/classic/ClassicFilterRow.tsx",
	entry: "main.tsx",
} as const;

interface Edge {
	to: string;
	dynamic: boolean;
}

const IMPORT_RE =
	/(?:^|[\s;])(?:import|export)\s+(type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
	}
	return out;
}

function resolveImport(from: string, spec: string, known: Set<string>): string | null {
	if (!spec.startsWith(".")) return null;
	const base = resolve(dirname(from), spec).replace(/\.js$/, "");
	for (const candidate of [
		`${base}.ts`,
		`${base}.tsx`,
		join(base, "index.ts"),
		join(base, "index.tsx"),
	]) {
		if (known.has(candidate)) return candidate;
	}
	return null;
}

export function buildGraph(webRoot: string): Map<string, Edge[]> {
	const files = walk(webRoot);
	const known = new Set(files);
	const graph = new Map<string, Edge[]>();
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		const edges: Edge[] = [];
		for (const m of text.matchAll(IMPORT_RE)) {
			// A type-only import is erased at build time: it puts nothing in a chunk.
			if (m[1]) continue;
			const spec = m[2] ?? m[3];
			if (!spec) continue;
			const to = resolveImport(file, spec, known);
			if (to) edges.push({ to, dynamic: m[3] !== undefined });
		}
		graph.set(file, edges);
	}
	return graph;
}

const inDir = (rel: string, dir: string) => rel.split("/").includes(dir);

function staticClosure(graph: Map<string, Edge[]>, entry: string): Set<string> {
	const seen = new Set<string>();
	const stack = [entry];
	while (stack.length > 0) {
		const f = stack.pop() as string;
		if (seen.has(f)) continue;
		seen.add(f);
		for (const e of graph.get(f) ?? []) if (!e.dynamic) stack.push(e.to);
	}
	return seen;
}

function anyClosure(graph: Map<string, Edge[]>, entries: string[]): Set<string> {
	const seen = new Set<string>();
	const stack = [...entries];
	while (stack.length > 0) {
		const f = stack.pop() as string;
		if (seen.has(f)) continue;
		seen.add(f);
		for (const e of graph.get(f) ?? []) stack.push(e.to);
	}
	return seen;
}

export function checkVariantImportGraph(webRoot: string): {
	violations: GraphViolation[];
	currentOnly: number;
	classicOnly: number;
} {
	const graph = buildGraph(webRoot);
	const rel = (f: string) => relative(webRoot, f);
	const files = [...graph.keys()];
	const currentFiles = files.filter((f) => inDir(rel(f), "current"));
	const classicFiles = files.filter((f) => inDir(rel(f), "classic"));
	const violations: GraphViolation[] = [];
	const fail = (rule: string, file: string, detail: string) =>
		violations.push({ rule, file: rel(file), detail });

	if (currentFiles.length === 0) fail("non-empty", webRoot, "no Current-only modules found");
	if (classicFiles.length === 0) fail("non-empty", webRoot, "no Classic-only modules found");

	for (const [file, edges] of graph) {
		const fromCurrent = inDir(rel(file), "current");
		const fromClassic = inDir(rel(file), "classic");
		for (const e of edges) {
			const toCurrent = inDir(rel(e.to), "current");
			const toClassic = inDir(rel(e.to), "classic");
			if (toCurrent && !fromCurrent && !e.dynamic)
				fail(
					"current-static",
					file,
					`statically imports Current-only ${rel(e.to)}; load it with import()`,
				);
			if (toCurrent && fromClassic)
				fail("classic-to-current", file, `Classic-only module imports Current-only ${rel(e.to)}`);
			if (toClassic && fromCurrent)
				fail("current-to-classic", file, `Current-only module imports Classic-only ${rel(e.to)}`);
		}
	}

	const named = (p: string) => join(webRoot, p);
	for (const p of [EXCLUSIONS.currentOnly, EXCLUSIONS.classicOnly, EXCLUSIONS.entry]) {
		if (!graph.has(named(p)))
			fail("named-module", named(p), "the guard's named module does not exist");
	}
	if (graph.has(named(EXCLUSIONS.entry))) {
		const first = staticClosure(graph, named(EXCLUSIONS.entry));
		if (first.has(named(EXCLUSIONS.currentOnly)))
			fail(
				"first-load",
				named(EXCLUSIONS.entry),
				`${EXCLUSIONS.currentOnly} is in the static first load`,
			);
		const fromCurrent = anyClosure(graph, currentFiles);
		if (fromCurrent.has(named(EXCLUSIONS.classicOnly)))
			fail("current-reach", named(EXCLUSIONS.classicOnly), "reachable from a Current-only module");
	}
	return { violations, currentOnly: currentFiles.length, classicOnly: classicFiles.length };
}

if (import.meta.main) {
	const flag = process.argv.indexOf("--root");
	const root =
		flag === -1 ? new URL("../src/web", import.meta.url).pathname : process.argv[flag + 1];
	if (!root || !existsSync(root)) {
		console.error("check-variant-import-graph: --root needs an existing directory");
		process.exit(2);
	}
	const { violations, currentOnly, classicOnly } = checkVariantImportGraph(root);
	if (violations.length > 0) {
		for (const v of violations) console.error(`[${v.rule}] ${v.file}: ${v.detail}`);
		process.exit(1);
	}
	console.log(
		`variant import graph ok: ${currentOnly} Current-only modules, ${classicOnly} Classic-only modules`,
	);
}
