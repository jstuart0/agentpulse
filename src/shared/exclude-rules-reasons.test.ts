/**
 * Pins the exact reason strings of `loadExcludeRules` (AGEN-163). The trust checks behind it are shared with
 * the Codex enrollment file, and the relay carries a copy of them: whatever the extraction does, a person's
 * `agentpulse exclude check` must say the same words. Each case drives one branch.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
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
import { type ExcludeRulesFsProvider, loadExcludeRules } from "./exclude-rules.js";

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "ap-exclude-reasons-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

let n = 0;
function home(content: string | null = "/somewhere/else\n", dirMode = 0o700, fileMode = 0o600) {
	const h = join(BASE, `h${++n}`);
	const dir = join(h, ".agentpulse");
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, dirMode);
	if (content !== null) {
		const file = join(dir, "exclude");
		writeFileSync(file, content);
		chmodSync(file, fileMode);
	}
	return h;
}

function reasonOf(h: string, provider: ExcludeRulesFsProvider = {}) {
	const result = loadExcludeRules(h, provider);
	return { state: result.state, reason: result.reason };
}

const REASONS = {
	danglingDir: "the .agentpulse path is a link that points nowhere",
	notDir: "the .agentpulse path is not a directory",
	dirOwner: "the .agentpulse directory is not owned by you",
	dirWritable: "the .agentpulse directory is group- or world-writable",
	symlink: "the rules file is a symlink; recreate it with `agentpulse exclude add`",
	unreadable: "the rules file is unreadable",
	changed: "the rules file changed while it was being opened",
	notRegular: "the rules file is not a regular file",
	hardlink: "the rules file is a hardlink; recreate it with `agentpulse exclude add`",
	fileOwner: "the rules file is not owned by you; recreate it with `agentpulse exclude add`",
	fileWritable:
		"the rules file is group- or world-writable; run `chmod 600` on it, or recreate it with `agentpulse exclude add`",
	tooLarge: "the rules file is larger than 64 KiB",
} as const;

describe("loadExcludeRules reasons (byte-for-byte)", () => {
	test("no .agentpulse directory is none; no file in it is none", () => {
		expect(reasonOf(join(BASE, "nowhere"))).toEqual({ state: "none", reason: undefined });
		expect(reasonOf(home(null))).toEqual({ state: "none", reason: undefined });
	});

	test("a rules file with no rules is none", () => {
		expect(reasonOf(home("# nothing\n\n"))).toEqual({ state: "none", reason: undefined });
	});

	test("a dangling link in place of the directory", () => {
		const h = join(BASE, `h${++n}`);
		mkdirSync(h, { recursive: true });
		symlinkSync(join(BASE, "missing-target"), join(h, ".agentpulse"));
		expect(reasonOf(h)).toEqual({ state: "invalid", reason: REASONS.danglingDir });
	});

	test("the .agentpulse path is a file", () => {
		const h = join(BASE, `h${++n}`);
		mkdirSync(h, { recursive: true });
		writeFileSync(join(h, ".agentpulse"), "x");
		// A file there makes the lookup of .agentpulse/exclude fail with ENOTDIR: no rules.
		expect(reasonOf(h).state).toBe("none");
	});

	test("the directory is not owned by the caller", () => {
		expect(reasonOf(home(), { getuid: () => 999_999 })).toEqual({
			state: "invalid",
			reason: REASONS.dirOwner,
		});
	});

	test("the directory is group- or world-writable", () => {
		expect(reasonOf(home("/a\n", 0o770))).toEqual({
			state: "invalid",
			reason: REASONS.dirWritable,
		});
	});

	test("the rules file is a symlink", () => {
		const h = home(null);
		writeFileSync(join(BASE, `real${n}`), "/a\n");
		symlinkSync(join(BASE, `real${n}`), join(h, ".agentpulse", "exclude"));
		expect(reasonOf(h)).toEqual({ state: "invalid", reason: REASONS.symlink });
	});

	test("an open refused for permission is unreadable; any other open failure is changed while opening", () => {
		const eacces = () => {
			throw Object.assign(new Error("denied"), { code: "EACCES" });
		};
		const other = () => {
			throw Object.assign(new Error("gone"), { code: "ENOENT" });
		};
		expect(reasonOf(home(), { open: eacces })).toEqual({
			state: "invalid",
			reason: REASONS.unreadable,
		});
		expect(reasonOf(home(), { open: other })).toEqual({
			state: "invalid",
			reason: REASONS.changed,
		});
	});

	test("an identity that moves between lstat and fstat is changed while opening", () => {
		expect(
			reasonOf(home(), {
				fstat: (fd) => {
					const st = require("node:fs").fstatSync(fd);
					return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: st.ino + 1 });
				},
			}),
		).toEqual({ state: "invalid", reason: REASONS.changed });
	});

	test("an opened thing that is not a regular file", () => {
		expect(
			reasonOf(home(), {
				fstat: (fd) => {
					const st = require("node:fs").fstatSync(fd);
					return {
						dev: st.dev,
						ino: st.ino,
						nlink: st.nlink,
						uid: st.uid,
						mode: st.mode,
						size: st.size,
						mtimeMs: st.mtimeMs,
						isSymbolicLink: () => false,
						isFile: () => false,
						isDirectory: () => false,
					};
				},
			}),
		).toEqual({ state: "invalid", reason: REASONS.notRegular });
	});

	test("a hardlinked rules file", () => {
		const h = home();
		linkSync(join(h, ".agentpulse", "exclude"), join(h, ".agentpulse", "second-name"));
		expect(reasonOf(h)).toEqual({ state: "invalid", reason: REASONS.hardlink });
	});

	test("the file is not owned by the caller, and a group-writable file", () => {
		// Directory ownership is checked first, so a foreign uid is reported against the directory.
		expect(reasonOf(home("/a\n", 0o700, 0o660))).toEqual({
			state: "invalid",
			reason: REASONS.fileWritable,
		});
	});

	test("the file is not owned by the caller", () => {
		expect(
			reasonOf(home(), {
				fstat: (fd) => {
					const st = require("node:fs").fstatSync(fd);
					return {
						dev: st.dev,
						ino: st.ino,
						nlink: st.nlink,
						uid: st.uid + 1,
						mode: st.mode,
						size: st.size,
						mtimeMs: st.mtimeMs,
						isSymbolicLink: () => false,
						isFile: () => true,
						isDirectory: () => false,
					};
				},
			}),
		).toEqual({ state: "invalid", reason: REASONS.fileOwner });
	});

	test("a file over 64 KiB", () => {
		expect(reasonOf(home(`${"# x\n".repeat(17_000)}`))).toEqual({
			state: "invalid",
			reason: REASONS.tooLarge,
		});
	});

	test("a file that cannot be read after it was opened", () => {
		expect(
			reasonOf(home(), {
				readFd: () => {
					throw new Error("io");
				},
			}),
		).toEqual({ state: "invalid", reason: REASONS.unreadable });
	});

	test("an invalid line carries its own message and line number", () => {
		const result = loadExcludeRules(home("/ok\nrelative/path\n"));
		expect(result.state).toBe("invalid");
		expect(result.line).toBe(2);
		expect(result.reason).toContain("use an absolute path (or ~/...)");
	});
});
