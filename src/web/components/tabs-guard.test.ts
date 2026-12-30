import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !p.includes("/test-utils/"))
			out.push(p);
	}
	return out;
}

test('role="tablist" is written only by the shared Tabs primitive (M4)', () => {
	const files = walk(ROOT);
	expect(files.length).toBeGreaterThan(100);
	const hits = files
		.filter((f) => readFileSync(f, "utf8").includes('role="tablist"'))
		.map((f) => relative(ROOT, f));
	expect(hits).toEqual(["components/Tabs.tsx"]);
});
