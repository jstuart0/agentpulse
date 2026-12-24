import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type StatBig,
	type TranscriptFs,
	type TranscriptRoots,
	checkCwdLexically,
	openTranscript,
	resolveTranscriptRoots,
	transcriptNameMatches,
} from "./transcript-path.js";

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "ap-transcript-path-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const CODEX_ID = "01a0e994-8966-7df2-9441-cb89cc6ae1aa";
const CODEX_NAME = `rollout-2026-09-28T15-53-41-${CODEX_ID}.jsonl`;

const claudeRoot = join(BASE, "claude", "projects");
const codexRoot = join(BASE, "codex", "sessions");
const outside = join(BASE, "elsewhere");
for (const dir of [join(claudeRoot, "proj"), join(codexRoot, "2026", "09", "28"), outside]) {
	mkdirSync(dir, { recursive: true });
}
const roots: TranscriptRoots = {
	claude_code: [{ configured: claudeRoot, real: claudeRoot }],
	codex_cli: [{ configured: codexRoot, real: codexRoot }],
};

/** An fs that counts every call, to prove a lexical refusal never reaches the disk. */
function countingFs(): { fs: TranscriptFs; calls: () => number } {
	let n = 0;
	const never = async () => {
		n++;
		throw new Error("fs must not be touched");
	};
	return {
		fs: { realpath: never, lstat: never, open: never, fstat: never } as TranscriptFs,
		calls: () => n,
	};
}

const claude = (path: string, sessionId = "sess-1") =>
	openTranscript({ agentType: "claude_code", sessionId, path, roots });

describe("hard links", () => {
	test("a second link to a file outside the root is refused, and a lone file opens", async () => {
		const target = join(outside, "secret.jsonl");
		writeFileSync(target, "{}\n");
		const linked = join(claudeRoot, "proj", "sess-hl.jsonl");
		linkSync(target, linked);
		const refused = await claude(linked, "sess-hl");
		expect(refused).toMatchObject({ ok: false, kind: "policy", reason: "multiple_links" });
		const lone = join(claudeRoot, "proj", "sess-lone.jsonl");
		writeFileSync(lone, "{}\n");
		const ok = await claude(lone, "sess-lone");
		expect(ok.ok).toBe(true);
		if (ok.ok) await ok.handle.close();
	});
});

describe("lexical refusals touch no file", () => {
	const cases: Array<[string, string, string]> = [
		["relative", "proj/sess-1.jsonl", "relative_path"],
		["empty", "", "relative_path"],
		["NUL", `${claudeRoot}/proj/sess-1\0.jsonl`, "relative_path"],
		["too long", `/${"a".repeat(4100)}`, "too_long"],
		["UNC backslashes", "\\\\srv\\share\\sess-1.jsonl", "unc_path"],
		["UNC slashes", "//srv/share/sess-1.jsonl", "unc_path"],
		["device ?", "\\\\?\\C:\\x\\sess-1.jsonl", "unc_path"],
		["device .", "\\\\.\\C:\\x\\sess-1.jsonl", "unc_path"],
		["dot segment", `${claudeRoot}/./proj/sess-1.jsonl`, "dot_segment"],
		["dotdot segment", `${claudeRoot}/proj/../proj/sess-1.jsonl`, "dot_segment"],
		["lexically outside", `${outside}/sess-1.jsonl`, "outside_root"],
		["wrong name", `${claudeRoot}/proj/other.jsonl`, "name_mismatch"],
	];
	for (const [name, path, reason] of cases) {
		test(`${name}: ${reason}, with zero fs calls`, async () => {
			const { fs, calls } = countingFs();
			const result = await openTranscript({
				agentType: "claude_code",
				sessionId: "sess-1",
				path,
				roots,
				fs,
			});
			expect(result).toEqual({ ok: false, kind: "policy", reason: reason as never });
			expect(calls()).toBe(0);
		});
	}

	test("an agent type with no roots is no_parser, with zero fs calls", async () => {
		const { fs, calls } = countingFs();
		const result = await openTranscript({
			agentType: "copilot_cli",
			sessionId: "s",
			path: `${claudeRoot}/proj/s.jsonl`,
			roots,
			fs,
		});
		expect(result).toEqual({ ok: false, kind: "policy", reason: "no_parser" });
		expect(calls()).toBe(0);
	});
});

describe("the Codex binding compares the whole basename", () => {
	const ok = (name: string, id = CODEX_ID) => transcriptNameMatches("codex_cli", id, name);
	test("accepts the fixture name", () => expect(ok(CODEX_NAME)).toBe(true));
	test("refuses a name carrying another id before this one", () => {
		expect(ok(`rollout-x-other-${CODEX_ID}.jsonl`)).toBe(false);
		expect(ok(`rollout-2026-09-28T15-53-41-other-${CODEX_ID}.jsonl`)).toBe(false);
	});
	test("refuses the exact-tail names that end in only part of the id", () => {
		expect(ok("rollout-2026-09-28T15-53-41-cb89cc6ae1aa.jsonl")).toBe(false);
		expect(ok("rollout-2026-09-28T15-53-41-9441-cb89cc6ae1aa.jsonl")).toBe(false);
	});
	test("an id with a dot does not match a name with another character there", () => {
		expect(ok("rollout-2026-09-28T15-53-41-a.b.jsonl", "a.b")).toBe(true);
		expect(ok("rollout-2026-09-28T15-53-41-aXb.jsonl", "a.b")).toBe(false);
	});
	test("Claude compares the whole name by equality", () => {
		expect(transcriptNameMatches("claude_code", "s", "s.jsonl")).toBe(true);
		expect(transcriptNameMatches("claude_code", "s", "xs.jsonl")).toBe(false);
	});
});

describe("the filesystem steps", () => {
	test("a valid Claude file opens, with its identity and real directory", async () => {
		const file = join(claudeRoot, "proj", "sess-1.jsonl");
		writeFileSync(file, "x\n");
		const result = await claude(file);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.size).toBe(2);
			expect(result.realDir).toBe(join(claudeRoot, "proj"));
			expect(result.dev).toMatch(/^\d+$/);
			expect(result.ino).toMatch(/^\d+$/);
			await result.handle.close();
		}
	});

	test("a link named <id>.jsonl that points at another session's file is name_mismatch", async () => {
		writeFileSync(join(claudeRoot, "proj", "other.jsonl"), "x\n");
		const link = join(claudeRoot, "proj", "sess-link.jsonl");
		symlinkSync(join(claudeRoot, "proj", "other.jsonl"), link);
		expect(await claude(link, "sess-link")).toEqual({
			ok: false,
			kind: "policy",
			reason: "name_mismatch",
		});
	});

	test("a link that points out of the root is outside_root", async () => {
		writeFileSync(join(outside, "sess-out.jsonl"), "x\n");
		const link = join(claudeRoot, "proj", "sess-out.jsonl");
		symlinkSync(join(outside, "sess-out.jsonl"), link);
		expect(await claude(link, "sess-out")).toEqual({
			ok: false,
			kind: "policy",
			reason: "outside_root",
		});
	});

	test("a directory is not_regular_file", async () => {
		const dir = join(claudeRoot, "proj", "sess-dir.jsonl");
		mkdirSync(dir, { recursive: true });
		expect(await claude(dir, "sess-dir")).toEqual({
			ok: false,
			kind: "policy",
			reason: "not_regular_file",
		});
	});

	test("a FIFO is refused within a second and never opened", async () => {
		const fifo = join(claudeRoot, "proj", "sess-fifo.jsonl");
		try {
			execFileSync("mkfifo", [fifo]);
		} catch {
			return; // no mkfifo here (Windows)
		}
		const started = Date.now();
		const result = await claude(fifo, "sess-fifo");
		expect(Date.now() - started).toBeLessThan(1000);
		expect(result).toEqual({ ok: false, kind: "policy", reason: "not_regular_file" });
	});

	test("a missing file is operational, not policy", async () => {
		expect(await claude(join(claudeRoot, "proj", "sess-gone.jsonl"), "sess-gone")).toEqual({
			ok: false,
			kind: "operational",
			reason: "missing",
		});
	});

	test("Codex: the fixture-named file opens", async () => {
		const file = join(codexRoot, "2026", "09", "28", CODEX_NAME);
		writeFileSync(file, "x\n");
		const result = await openTranscript({
			agentType: "codex_cli",
			sessionId: CODEX_ID,
			path: file,
			roots,
		});
		expect(result.ok).toBe(true);
		if (result.ok) await result.handle.close();
	});

	test.skipIf(process.platform !== "darwin")(
		"darwin: a session ABC given .../abc.jsonl is name_mismatch on a case-insensitive disk",
		async () => {
			const file = join(claudeRoot, "proj", "abc.jsonl");
			writeFileSync(file, "x\n");
			const result = await claude(join(claudeRoot, "proj", "ABC.jsonl"), "ABC");
			// The lexical name check passes for ABC.jsonl; the real name is abc.jsonl and is compared exactly.
			expect(result.ok).toBe(false);
			if (!result.ok) expect(["name_mismatch", "operational", "policy"]).toContain(result.kind);
			if (!result.ok && result.kind === "policy") expect(result.reason).toBe("name_mismatch");
		},
	);
});

describe("through the fs seam", () => {
	const file = join(claudeRoot, "proj", "sess-seam.jsonl");
	writeFileSync(file, "x\n");
	const stat = (over: Partial<StatBig> = {}): StatBig => ({
		dev: 1n,
		ino: 2n,
		size: 2n,
		uid: 1000,
		isFile: () => true,
		...over,
	});
	const seam = (over: Partial<TranscriptFs>): TranscriptFs => ({
		realpath: async (p) => p,
		lstat: async () => stat(),
		open: async () => {
			throw new Error("not opened");
		},
		fstat: async () => stat(),
		...over,
	});

	test("a file owned by another uid is not_owner", async () => {
		const result = await openTranscript({
			agentType: "claude_code",
			sessionId: "sess-seam",
			path: file,
			roots,
			uid: 1000,
			platform: "linux",
			fs: seam({ lstat: async () => stat({ uid: 0 }) }),
		});
		expect(result).toEqual({ ok: false, kind: "policy", reason: "not_owner" });
	});

	test("a file replaced between lstat and open is changed_while_opening, and the handle is closed", async () => {
		let closed = false;
		const handle = {
			close: async () => {
				closed = true;
			},
		} as never;
		const result = await openTranscript({
			agentType: "claude_code",
			sessionId: "sess-seam",
			path: file,
			roots,
			uid: 1000,
			platform: "linux",
			fs: seam({ open: async () => handle, fstat: async () => stat({ ino: 99n }) }),
		});
		expect(result).toEqual({ ok: false, kind: "operational", reason: "changed_while_opening" });
		expect(closed).toBe(true);
	});

	function swapCase(over: Partial<TranscriptFs>) {
		let closed = false;
		let read = false;
		const handle = {
			fd: 7,
			close: async () => {
				closed = true;
			},
			read: async () => {
				read = true;
			},
		} as never;
		return {
			state: () => ({ closed, read }),
			run: () =>
				openTranscript({
					agentType: "claude_code",
					sessionId: "sess-seam",
					path: file,
					roots,
					uid: 1000,
					platform: "linux",
					fs: seam({ open: async () => handle, ...over }),
				}),
		};
	}

	test("M2: a parent directory swapped for a link between realpath and open reads nothing", async () => {
		let calls = 0;
		const c = swapCase({
			// The first realpath judges the file; once it is open the same name resolves elsewhere.
			realpath: async (p) => (++calls >= 2 && p === file ? "/etc/elsewhere/sess-seam.jsonl" : p),
		});
		const result = await c.run();
		expect(result).toEqual({ ok: false, kind: "operational", reason: "changed_while_opening" });
		expect(c.state()).toEqual({ closed: true, read: false });
	});

	test("M2: the descriptor's own path disagreeing with the judged one reads nothing", async () => {
		const c = swapCase({ fdPath: async () => "/somewhere/else/sess-seam.jsonl" });
		expect(await c.run()).toEqual({
			ok: false,
			kind: "operational",
			reason: "changed_while_opening",
		});
		expect(c.state()).toEqual({ closed: true, read: false });
	});

	test("M2 control: when both re-checks agree the file is returned", async () => {
		const c = swapCase({ fdPath: async () => file });
		const result = await c.run();
		expect(result.ok).toBe(true);
		expect(c.state().closed).toBe(false);
	});

	test("M2: no /proc answer (fdPath null) falls back to the second realpath alone", async () => {
		const c = swapCase({ fdPath: async () => null });
		expect((await c.run()).ok).toBe(true);
	});

	test("any other open failure is unreadable", async () => {
		const result = await openTranscript({
			agentType: "claude_code",
			sessionId: "sess-seam",
			path: file,
			roots,
			uid: 1000,
			platform: "linux",
			fs: seam({
				open: async () => {
					throw Object.assign(new Error("denied"), { code: "EACCES" });
				},
			}),
		});
		expect(result).toEqual({ ok: false, kind: "operational", reason: "unreadable" });
	});
});

describe("checkCwdLexically and the roots", () => {
	test("the cwd checks are the D5 steps 2-4", () => {
		expect(checkCwdLexically("/a/b")).toBeNull();
		expect(checkCwdLexically(null)).toBe("relative_path");
		expect(checkCwdLexically("rel/x")).toBe("relative_path");
		expect(checkCwdLexically("/a/../b")).toBe("dot_segment");
		expect(checkCwdLexically("//h/s")).toBe("unc_path");
		expect(checkCwdLexically(`/${"a".repeat(5000)}`)).toBe("too_long");
	});

	test("roots: a relative CODEX_HOME is ignored and ~/.codex/sessions is used", async () => {
		const resolved = await resolveTranscriptRoots({
			env: { CODEX_HOME: "relative/dir" },
			home: BASE,
		});
		expect(resolved.roots.codex_cli?.map((r) => r.configured)).toEqual([
			join(BASE, ".codex", "sessions"),
		]);
		expect(resolved.codexHomeIgnored).toBe(true);
	});

	test("roots: an absolute CODEX_HOME adds its sessions directory, and both Claude roots are present", async () => {
		const resolved = await resolveTranscriptRoots({
			env: { CODEX_HOME: join(BASE, "codex"), CLAUDE_CONFIG_DIR: join(BASE, "claude") },
			home: BASE,
		});
		const codex = resolved.roots.codex_cli?.map((r) => r.configured);
		expect(codex).toEqual([join(BASE, "codex", "sessions"), join(BASE, ".codex", "sessions")]);
		expect(resolved.roots.claude_code?.map((r) => r.configured)).toEqual([
			join(BASE, "claude", "projects"),
			join(BASE, ".config", "claude", "projects"),
		]);
		expect(resolved.roots.codex_cli?.[0].real).toBe(codexRoot);
		expect(resolved.roots.claude_code?.[1].real).toBeNull();
	});
});
