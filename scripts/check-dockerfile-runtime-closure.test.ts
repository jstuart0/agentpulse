/**
 * The runner stage of the Dockerfile copies a fixed list of paths from the builder. Every file the server
 * loads at runtime (found by bundling src/server/index.ts, packages left external) must sit under one of
 * them, or the image crash-loops at boot with "cannot find module" (src/server/services/update-check.ts
 * importing src/supervisor/config.ts was the case that missed). Type-only imports are erased by the
 * bundler, so they don't count, matching what runs.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ENTRY = "src/server/index.ts";

function runnerStageCopies(dockerfile: string): string[] {
	const runner = dockerfile.split(/^FROM .* AS runner$/m)[1] ?? "";
	return [...runner.matchAll(/^COPY\s+(?:--\S+\s+)*--from=builder\s+\/app\/(\S+)\s/gm)].map((m) =>
		(m[1] ?? "").replace(/\/$/, ""),
	);
}

function isCovered(input: string, copied: string[]): boolean {
	return copied.some((c) => input === c || input.startsWith(`${c}/`));
}

describe("Dockerfile runner stage covers the server's runtime imports", () => {
	const copied = runnerStageCopies(readFileSync(join(ROOT, "Dockerfile"), "utf8"));

	test("the parser sees the known runner-stage copies", () => {
		for (const expected of ["src/server", "src/shared", "package.json", "drizzle", "scripts"]) {
			expect(copied).toContain(expected);
		}
	});

	test("every file in the server entry's import closure is copied into the image", () => {
		let inputs: string[] = [];
		// The CLI, not Bun.build: the in-process API fails to resolve `.js` specifiers under this repo's test preloads.
		const out = mkdtempSync(join(tmpdir(), "docker-closure-"));
		try {
			const build = Bun.spawnSync(
				[
					"bun",
					"build",
					ENTRY,
					"--target",
					"bun",
					"--packages",
					"external",
					"--outdir",
					out,
					`--metafile=${join(out, "meta.json")}`,
				],
				{ cwd: ROOT, stdout: "pipe", stderr: "pipe" },
			);
			expect(build.stderr.toString() + build.stdout.toString()).not.toContain("error:");
			expect(build.exitCode).toBe(0);
			const meta = JSON.parse(readFileSync(join(out, "meta.json"), "utf8")) as {
				inputs: Record<string, unknown>;
			};
			inputs = Object.keys(meta.inputs);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
		// Population floor: the closure is hundreds of files, and the known cross-directory import is in it.
		expect(inputs.length).toBeGreaterThan(100);
		expect(inputs).toContain("src/supervisor/config.ts");
		expect(inputs.filter((f) => !isCovered(f, copied))).toEqual([]);
	}, 60_000);

	test("isCovered rejects a directory that is not copied (positive control)", () => {
		expect(isCovered("src/supervisor/config.ts", ["src/server", "src/shared"])).toBe(false);
		expect(isCovered("src/serverless/x.ts", ["src/server"])).toBe(false);
		expect(isCovered("src/server/a.ts", ["src/server"])).toBe(true);
	});
});
