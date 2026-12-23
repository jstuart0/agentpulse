/**
 * The one Codex home rule (AGEN-163, D16) at every site that resolves it: `CODEX_HOME` counts only when it is
 * non-empty and absolute, else `<home>/.codex`. The three shell sites run under `sh` in a throwaway HOME; the
 * PowerShell site is checked by its text (PowerShell is not executed here); the TypeScript sites share the
 * resolver; the relay carries `relayCodexHome`, held equal to it by a table.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	codexHomeIgnored,
	isAbsoluteCodexHome,
	resolveCodexHome,
} from "../src/shared/codex-home.js";
import { isForbiddenCwd, relayCodexHome, resolveRelayPaths } from "./relay.ts?module";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), "ap-codex-home-")));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** The sh `case ... esac` block that resolves CODEX_DIR, from a script or from the setup.ts template. */
function shBlock(source: string): string {
	const start = source.indexOf('case "${CODEX_HOME:-}" in');
	const end = source.indexOf("esac", start);
	if (start === -1 || end === -1) throw new Error("no CODEX_HOME case block");
	return source.slice(start, end + 4);
}

const SH_SITES: Array<[string, () => string]> = [
	["scripts/setup-hooks.sh", () => shBlock(read("scripts/setup-hooks.sh"))],
	["scripts/setup-relay.sh", () => shBlock(read("scripts/setup-relay.sh"))],
	[
		"src/server/routes/setup.ts",
		// The template escapes `$` and `${` for the surrounding JavaScript template literal.
		() => shBlock(read("src/server/routes/setup.ts").replace(/\\\$/g, "$").replace(/\\`/g, "`")),
	],
];

function runSh(block: string, codexHome: string | undefined) {
	const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: SCRATCH };
	if (codexHome !== undefined) env.CODEX_HOME = codexHome;
	const result = spawnSync("sh", ["-c", `${block}\nprintf '%s' "$CODEX_DIR"`], {
		env,
		encoding: "utf8",
	});
	return { dir: result.stdout, stderr: result.stderr, status: result.status };
}

const TABLE: Array<[string, string | undefined, "home" | "value"]> = [
	["unset", undefined, "home"],
	["empty", "", "home"],
	["relative", "rel", "home"],
	["dot-relative", "./rel", "home"],
	["drive-relative (C:foo)", "C:foo", "home"],
	["absolute", "/abs", "value"],
	["absolute with trailing slash", "/abs/", "value"],
];

describe("the shell sites", () => {
	for (const [site, block] of SH_SITES) {
		for (const [name, value, expects] of TABLE) {
			test(`${site}: CODEX_HOME ${name}`, () => {
				const { dir, stderr, status } = runSh(block(), value);
				expect(status).toBe(0);
				expect(dir).toBe(expects === "value" ? (value as string) : join(SCRATCH, ".codex"));
				const warned = stderr.includes("CODEX_HOME is not an absolute path; using ~/.codex");
				expect(warned).toBe(value === "rel" || value === "./rel" || value === "C:foo");
			});
		}
	}
});

describe("the other sites", () => {
	test("seven sites were found, one per file or call", () => {
		const found = [
			read("src/server/routes/setup.ts").includes('case "\\${CODEX_HOME:-}" in'),
			read("scripts/setup-hooks.sh").includes('case "${CODEX_HOME:-}" in'),
			read("scripts/setup-relay.sh").includes('case "${CODEX_HOME:-}" in'),
			read("scripts/install-local.ps1").includes("$codexHomeAbsolute = $env:CODEX_HOME -and"),
			read("bin/cli.ts").includes("const codexDir = resolveCodexHome(process.env, home);"),
			read("bin/cli.ts").includes('join(resolveCodexHome(process.env, home), "hooks.json")'),
			read("scripts/relay.ts").includes("const codexHome = relayCodexHome(env, home);"),
		];
		expect(found).toHaveLength(7);
		expect(found.every(Boolean)).toBe(true);
	});

	test("the PowerShell site accepts only a drive and separator or a UNC path, the win32 rule (text only)", () => {
		const ps = read("scripts/install-local.ps1");
		expect(ps).toContain("$codexHomeAbsolute = $env:CODEX_HOME -and");
		// IsPathRooted would call `C:foo` and `\\foo` absolute; the site must not use it for this.
		expect(ps).not.toContain("IsPathRooted($env:CODEX_HOME)");
		const pattern = /-match '(\^[^']+)'/.exec(ps.slice(ps.indexOf("$codexHomeAbsolute")))?.[1];
		expect(pattern).toBeDefined();
		// The same regex run as JavaScript (the syntax used here is common to both engines).
		const re = new RegExp(pattern as string);
		for (const [value, ok] of [
			["C:\\codex", true],
			["C:/codex", true],
			["\\\\server\\share", true],
			["C:foo", false],
			["C:\\x", true],
			["\\\\s\\sh\\x", true],
			["\\Codex", false],
			["/Codex", false],
			["\\\\", false],
			["rel", false],
			["./rel", false],
		] as const) {
			expect([value, re.test(value)]).toEqual([value, ok]);
			expect([value, isAbsoluteCodexHome(value, "win32")]).toEqual([value, ok]);
		}
		expect(ps).toContain("CODEX_HOME is not an absolute path; using ~/.codex");
	});

	test("relayCodexHome refuses (null) with no absolute home, and never returns a relative path", () => {
		expect(relayCodexHome({}, "")).toBeNull();
		expect(relayCodexHome({ CODEX_HOME: "rel" }, "")).toBeNull();
		expect(relayCodexHome({ CODEX_HOME: "C:foo" }, "rel-home")).toBeNull();
		expect(relayCodexHome({ CODEX_HOME: "/abs" }, "")).toBe("/abs");
		const paths = resolveRelayPaths({ stateDir: "/s" } as never, { CODEX_HOME: "rel" }, "/r.ts");
		expect(paths.codexIndexFile).toBe("");
	});

	test("the relay's forbidden-directory check includes the absolute CODEX_HOME, not only ~/.codex", () => {
		expect(
			isForbiddenCwd("/elsewhere/codex-home/sessions", "/h", {
				codexHome: "/elsewhere/codex-home",
			}),
		).toBe(true);
		expect(
			isForbiddenCwd("/elsewhere/codex-home", "/h", { codexHome: "/elsewhere/codex-home" }),
		).toBe(true);
		expect(isForbiddenCwd("/elsewhere/other", "/h", { codexHome: "/elsewhere/codex-home" })).toBe(
			false,
		);
		expect(isForbiddenCwd("/h/.codex/x", "/h", { codexHome: null })).toBe(true);
	});

	test("no site still reads CODEX_HOME with the old `or default` form", () => {
		for (const rel of [
			"scripts/setup-hooks.sh",
			"scripts/setup-relay.sh",
			"src/server/routes/setup.ts",
			"bin/cli.ts",
			"scripts/relay.ts",
		]) {
			expect(read(rel)).not.toMatch(/CODEX_HOME:-\$|CODEX_HOME \|\|/);
		}
	});
});

describe("the TypeScript resolver and the relay's copy", () => {
	for (const [name, value, expects] of TABLE) {
		test(`resolveCodexHome and relayCodexHome agree: ${name}`, () => {
			const want = expects === "value" ? (value as string) : join("/h", ".codex");
			expect(resolveCodexHome({ CODEX_HOME: value }, "/h")).toBe(want);
			expect(relayCodexHome({ CODEX_HOME: value }, "/h")).toBe(want);
		});
	}

	// Judged as win32: Node's isAbsolute says yes to `\\Codex` and `/Codex`, which depend on the current drive.
	const WIN32: Array<[string, boolean]> = [
		["\\Codex", false],
		["/Codex", false],
		["C:foo", false],
		["C:\\x", true],
		["C:/x", true],
		["\\\\s\\sh\\x", true],
		["rel", false],
		["", false],
	];
	for (const [value, ok] of WIN32) {
		test(`win32: CODEX_HOME ${JSON.stringify(value)} is ${ok ? "absolute" : "ignored"} in the resolver and the relay copy`, () => {
			const want = ok ? value : join("/h", ".codex");
			expect(resolveCodexHome({ CODEX_HOME: value }, "/h", "win32")).toBe(want);
			expect(codexHomeIgnored({ CODEX_HOME: value }, "win32")).toBe(value.length > 0 && !ok);
			if (ok) expect(relayCodexHome({ CODEX_HOME: value }, "C:\\h", "win32")).toBe(value);
			else
				expect(relayCodexHome({ CODEX_HOME: value }, "C:\\h", "win32")).toBe(
					join("C:\\h", ".codex"),
				);
		});
	}

	test("codexHomeIgnored is true only for a non-empty relative value", () => {
		expect(codexHomeIgnored({})).toBe(false);
		expect(codexHomeIgnored({ CODEX_HOME: "" })).toBe(false);
		expect(codexHomeIgnored({ CODEX_HOME: "rel" })).toBe(true);
		expect(codexHomeIgnored({ CODEX_HOME: "/abs" })).toBe(false);
	});

	test("the relay's index file follows the rule: a relative CODEX_HOME is ignored", () => {
		const paths = resolveRelayPaths(
			{ stateDir: "/s" } as never,
			{ HOME: "/h", CODEX_HOME: "rel" },
			"/r.ts",
		);
		expect(paths.codexIndexFile).toBe("/h/.codex/session_index.jsonl");
		const abs = resolveRelayPaths(
			{ stateDir: "/s" } as never,
			{ HOME: "/h", CODEX_HOME: "/c" },
			"/r.ts",
		);
		expect(abs.codexIndexFile).toBe("/c/session_index.jsonl");
	});
});
