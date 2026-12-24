import { describe, expect, test } from "bun:test";
import {
	POSIX_PLATFORMS,
	differsFromRootOnlyByCase,
	hostPathFamily,
	isFullHostPath,
	isWithinRoots,
	notFullPathMessage,
} from "./host-paths.js";

describe("hostPathFamily", () => {
	test("the posix list is pinned by set equality", () => {
		expect(([...POSIX_PLATFORMS] as string[]).sort()).toEqual(
			[
				"darwin",
				"linux",
				"freebsd",
				"openbsd",
				"netbsd",
				"sunos",
				"aix",
				"android",
				"haiku",
			].sort(),
		);
	});
	test("every listed platform gives its family", () => {
		for (const p of POSIX_PLATFORMS) expect(hostPathFamily(p)).toBe("posix");
		expect(hostPathFamily("win32")).toBe("win32");
	});
	test("cygwin, empty, unknown and the old test value are refused with a reason", () => {
		const cygwin = hostPathFamily("cygwin");
		expect(cygwin).toEqual({ refused: expect.stringContaining("Cygwin") });
		expect(hostPathFamily("")).toEqual({
			refused: "Unknown host platform ''. Update the supervisor on that host.",
		});
		expect(hostPathFamily("plan9")).toEqual({
			refused: "Unknown host platform 'plan9'. Update the supervisor on that host.",
		});
		expect(hostPathFamily("macos")).toEqual({
			refused: "Unknown host platform 'macos'. Update the supervisor on that host.",
		});
	});
});

describe("isFullHostPath", () => {
	test("posix", () => {
		expect(isFullHostPath("posix", "/a")).toBe(true);
		for (const bad of ["a", "C:\\x", "\\foo", "", "/a\0b"])
			expect(isFullHostPath("posix", bad)).toBe(false);
	});
	test("windows: full paths", () => {
		for (const ok of ["C:\\x", "c:/x", "\\\\srv\\share", "\\\\srv\\share\\x", "//srv/share/x"]) {
			expect(isFullHostPath("win32", ok)).toBe(true);
		}
	});
	test("windows: not full paths", () => {
		for (const bad of [
			"\\foo",
			"/foo",
			"/Users/a",
			"C:foo",
			"\\\\?\\C:\\x",
			"\\\\.\\pipe\\x",
			"\\\\srv",
			"\\\\srv\\",
			"\\\\?\\UNC\\srv\\share",
			"\\\\\\srv\\share",
			"C:\\x\0",
		]) {
			expect(isFullHostPath("win32", bad)).toBe(false);
		}
	});
	test("the message says why a device path is refused", () => {
		expect(notFullPathMessage("win32", "w", "\\\\?\\C:\\x")).toContain("plain drive path");
		expect(notFullPathMessage("posix", "h", "work")).toStartWith("Not a full path on h.");
		// each family names only its own example
		expect(notFullPathMessage("win32", "h", "/tmp/x")).toContain("C:\\work\\project");
		expect(notFullPathMessage("win32", "h", "/tmp/x")).not.toContain("/home/you");
		expect(notFullPathMessage("posix", "h", "work")).toContain("/home/you/project");
		expect(notFullPathMessage("posix", "h", "work")).not.toContain("C:");
	});
});

describe("isWithinRoots", () => {
	test("posix", () => {
		expect(isWithinRoots("linux", "/Users/a/work/x", ["/Users/a/work"])).toBe(true);
		expect(isWithinRoots("linux", "/Users/a/work", ["/Users/a/work"])).toBe(true);
		expect(isWithinRoots("linux", "/Users/a/workshop", ["/Users/a/work"])).toBe(false);
		expect(isWithinRoots("linux", "/Users/a/work/../x", ["/Users/a/work"])).toBe(false);
		expect(isWithinRoots("linux", "work/x", ["/Users/a/work"])).toBe(false);
		expect(isWithinRoots("linux", "/x", ["relative/root"])).toBe(false);
	});
	test("windows: drive letters compare case-insensitively and a different drive is outside", () => {
		expect(isWithinRoots("win32", "c:\\Work\\x", ["C:\\Work"])).toBe(true);
		expect(isWithinRoots("win32", "C:\\Work\\x", ["C:\\Work"])).toBe(true);
		expect(isWithinRoots("win32", "D:\\x", ["C:\\Work"])).toBe(false);
		expect(isWithinRoots("win32", "C:\\Work\\..\\x", ["C:\\Work"])).toBe(false);
		expect(isWithinRoots("win32", "C:/Work/x", ["C:\\Work"])).toBe(true);
	});
	test("windows: folder names match exactly, only the drive or share may differ in case", () => {
		expect(isWithinRoots("win32", "C:\\work\\x", ["C:\\Work"])).toBe(false);
		expect(isWithinRoots("win32", "C:\\Work\\X", ["C:\\Work"])).toBe(true);
		expect(isWithinRoots("win32", "C:\\Work\\x", ["C:\\Work\\X"])).toBe(false);
		expect(isWithinRoots("win32", "\\\\srv\\share\\proj\\secret", ["\\\\srv\\share\\PROJ"])).toBe(
			false,
		);
		expect(isWithinRoots("win32", "\\\\SRV\\SHARE\\PROJ\\secret", ["\\\\srv\\share\\PROJ"])).toBe(
			true,
		);
		expect(isWithinRoots("win32", "C:\\work\\x", ["C:\\Work"], true)).toBe(true);
		expect(differsFromRootOnlyByCase("win32", "C:\\work\\x", ["C:\\Work"])).toBe(true);
		expect(differsFromRootOnlyByCase("win32", "C:\\Work\\x", ["C:\\Work"])).toBe(false);
		expect(differsFromRootOnlyByCase("win32", "D:\\x", ["C:\\Work"])).toBe(false);
		expect(differsFromRootOnlyByCase("linux", "/a/B", ["/a/b"])).toBe(false);
	});
	test("windows: UNC prefixes", () => {
		const root = ["\\\\srv\\share\\proj"];
		expect(isWithinRoots("win32", "\\\\srv\\share\\proj\\x", root)).toBe(true);
		expect(isWithinRoots("win32", "\\\\SRV\\Share\\proj\\x", root)).toBe(true);
		expect(isWithinRoots("win32", "\\\\srv\\other\\x", root)).toBe(false);
		expect(isWithinRoots("win32", "C:\\x", root)).toBe(false);
	});
	test("a refused platform is never within a root", () => {
		expect(isWithinRoots("cygwin", "/x", ["/x"])).toBe(false);
		expect(isWithinRoots("", "/x", ["/x"])).toBe(false);
	});
});
