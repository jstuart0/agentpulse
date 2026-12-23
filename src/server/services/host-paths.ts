/**
 * Directory rules by the platform of the machine a directory is on, not of this server. A supervisor reports
 * its `os.platform()`; the server may run on another system, so `node:path`'s defaults would judge a Windows
 * host's `C:\work` by POSIX rules (and `win32.isAbsolute` calls `\foo` and `/Users/a` absolute, which they
 * aren't on a particular drive).
 *
 * Hides: the platform families, what a full path is in each, and the comparison against a trusted root.
 * A leaf module (only `node:path`).
 */
import { posix, win32 } from "node:path";

export type HostPathFamily = "posix" | "win32";

/** The platforms `os.platform()` reports whose paths are `/`-rooted. Pinned by set equality in the test. */
export const POSIX_PLATFORMS = [
	"darwin",
	"linux",
	"freebsd",
	"openbsd",
	"netbsd",
	"sunos",
	"aix",
	"android",
	"haiku",
] as const;

export function hostPathFamily(platform: string): HostPathFamily | { refused: string } {
	if ((POSIX_PLATFORMS as readonly string[]).includes(platform)) return "posix";
	if (platform === "win32") return "win32";
	if (platform === "cygwin") {
		return {
			refused:
				"AgentPulse can't check directories for a Cygwin host: its paths can be written in Windows and POSIX forms. Run the supervisor on native Windows or in WSL instead.",
		};
	}
	return { refused: `Unknown host platform '${platform}'. Update the supervisor on that host.` };
}

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const UNC_PATH = /^[\\/]{2}([^\\/]+)[\\/]+[^\\/]+/;
const DEVICE_PATH = /^[\\/]{2}[?.][\\/]/;

/**
 * Is this a path that names one place on the host without help from a current drive or directory?
 * POSIX: starts with `/`. Windows: `C:\x` (either slash), or `\\server\share[\x]`. Refused on Windows:
 * `\foo`, `/foo`, drive-relative `C:foo`, the device forms `\\?\` and `\\.\`, and a bare `\\server`.
 */
export function isFullHostPath(family: HostPathFamily, cwd: string): boolean {
	if (cwd.includes("\0")) return false;
	if (family === "posix") return cwd.startsWith("/");
	if (DRIVE_PATH.test(cwd)) return true;
	if (DEVICE_PATH.test(cwd)) return false;
	const unc = UNC_PATH.exec(cwd);
	return unc !== null && unc[1] !== "?" && unc[1] !== ".";
}

/** Why a directory isn't a full path on this host, in words. */
export function notFullPathMessage(family: HostPathFamily, hostName: string, cwd: string): string {
	if (family === "win32" && DEVICE_PATH.test(cwd)) {
		return `Not a full path on ${hostName}. Use a plain drive path (for example C:\\work\\project), not a \\\\?\\ or \\\\.\\ path.`;
	}
	if (family === "win32") {
		return `Not a full path on ${hostName}. Use a drive path (for example C:\\work\\project).`;
	}
	return `Not a full path on ${hostName}. Use a full path (for example /home/you/project).`;
}

function rootPrefix(family: HostPathFamily, path: string): string {
	const mod = family === "win32" ? win32 : posix;
	const prefix = mod.parse(path).root;
	return family === "win32" ? prefix.replaceAll("/", "\\").toLowerCase() : prefix;
}

/** Path components after the drive or UNC share, which stay case-sensitive when roots are compared. */
function componentsAfterPrefix(path: string, mod: typeof win32 | typeof posix): string[] {
	return path.slice(mod.parse(path).root.length).split(/[\\/]/).filter(Boolean);
}

/**
 * Is `cwd` inside (or equal to) one of the roots, by the host's rules? Needs a full `cwd`; a root that isn't
 * a full path is skipped; any `..` segment is refused (the operating system follows a symlink before it
 * folds `..`, so a lexical fold proves nothing). A refused platform is never within a root.
 *
 * On Windows the drive letter and the UNC server and share match without regard to case, but every folder
 * name after them must match exactly: a case-sensitive folder or share can hold `proj` and `PROJ` as
 * different directories, and a fold would let one pass for the other. `foldCase` (only for asking "is this
 * just a capitalisation difference?") relaxes that.
 */
export function isWithinRoots(
	platform: string,
	cwd: string,
	roots: readonly string[],
	foldCase = false,
): boolean {
	const family = hostPathFamily(platform);
	if (typeof family === "object") return false;
	if (!isFullHostPath(family, cwd)) return false;
	if (cwd.split(/[\\/]/).includes("..")) return false;
	const mod = family === "win32" ? win32 : posix;
	const resolvedCwd = mod.resolve(cwd);
	for (const root of roots) {
		if (!isFullHostPath(family, root)) continue;
		const resolvedRoot = mod.resolve(root);
		if (rootPrefix(family, resolvedRoot) !== rootPrefix(family, resolvedCwd)) continue;
		if (family === "win32" && !foldCase) {
			const rootParts = componentsAfterPrefix(resolvedRoot, win32);
			const cwdParts = componentsAfterPrefix(resolvedCwd, win32);
			if (
				rootParts.length <= cwdParts.length &&
				rootParts.every((part, i) => part === cwdParts[i])
			) {
				return true;
			}
			continue;
		}
		const rel = mod.relative(resolvedRoot, resolvedCwd);
		if (!rel || (!rel.startsWith("..") && !mod.isAbsolute(rel))) return true;
	}
	return false;
}

/** Inside a root only if capitalisation is ignored (Windows): worth saying so, since the fix is to retype it. */
export function differsFromRootOnlyByCase(
	platform: string,
	cwd: string,
	roots: readonly string[],
): boolean {
	return !isWithinRoots(platform, cwd, roots) && isWithinRoots(platform, cwd, roots, true);
}
