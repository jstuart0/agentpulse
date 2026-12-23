/**
 * The transcript path judge (AGEN-163, D4/D5). The server reads a transcript only through `openTranscript`:
 * the path must be a regular file under the agent's own transcript directory on this machine, its real name
 * must bind it to the session, and it must be opened without following a link. `transcript-sync-readers.guard
 * .test.ts` holds this module to be the only server reader of a session's `transcriptPath`.
 *
 * Order: lexical checks first, filesystem last. Nothing touches the filesystem before the realpath step, so
 * a hostile path costs no I/O.
 */
import { constants as fsConstants } from "node:fs";
import { realpath as realpathCb } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fsp from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { codexHomeIgnored, resolveCodexHome } from "../../shared/codex-home.js";
import {
	TRANSCRIPT_OPERATIONAL_REASONS,
	TRANSCRIPT_POLICY_REASONS,
	type TranscriptOperationalReason,
	type TranscriptPolicyReason,
} from "../../shared/transcript-sync-status.js";
import type { AgentType } from "../../shared/types.js";

export { TRANSCRIPT_OPERATIONAL_REASONS, TRANSCRIPT_POLICY_REASONS };
export type { TranscriptOperationalReason, TranscriptPolicyReason };

export type TranscriptFile = FileHandle;

export const MAX_TRANSCRIPT_PATH_LENGTH = 4096;

/** A transcript directory as configured, and as the disk names it (null while it doesn't exist). */
export type TranscriptRoot = { configured: string; real: string | null };
export type TranscriptRoots = Partial<Record<AgentType, TranscriptRoot[]>>;

export type StatBig = {
	dev: bigint;
	ino: bigint;
	size: bigint;
	uid: bigint | number;
	nlink?: bigint | number;
	isFile(): boolean;
};

/** A test seam over the four filesystem calls. Production passes none. */
export type TranscriptFs = {
	realpath(path: string): Promise<string>;
	lstat(path: string): Promise<StatBig>;
	open(path: string, flags: number): Promise<FileHandle>;
	fstat(handle: FileHandle): Promise<StatBig>;
	/** Where the kernel says an open descriptor points (Linux `/proc/self/fd/N`); null where that is unavailable. */
	fdPath?(fd: number): Promise<string | null>;
};

const realFs: TranscriptFs = {
	realpath: (path) =>
		new Promise((resolve, reject) => {
			realpathCb.native(path, (err, resolved) => (err ? reject(err) : resolve(resolved)));
		}),
	lstat: (path) => fsp.lstat(path, { bigint: true }) as Promise<StatBig>,
	open: (path, flags) => fsp.open(path, flags),
	fstat: (handle) => handle.stat({ bigint: true }) as Promise<StatBig>,
	fdPath: async (fd) => {
		if (process.platform !== "linux") return null;
		try {
			return await fsp.readlink(`/proc/self/fd/${fd}`);
		} catch {
			return null;
		}
	},
};

const OPEN_FLAGS =
	fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const foldsCase = (platform: NodeJS.Platform) => platform === "darwin" || platform === "win32";

function splitSegments(path: string, platform: NodeJS.Platform): string[] {
	const parts = platform === "win32" ? path.split(/[\\/]+/) : path.split("/");
	return parts.filter((part) => part.length > 0);
}

/** Absolute in any of the forms an agent on any platform writes: rooted, a drive letter, or UNC. */
function looksAbsolute(path: string): boolean {
	return /^[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(path);
}

function isUnc(path: string): boolean {
	return /^[\\/]{2}/.test(path);
}

function hasDotSegment(path: string): boolean {
	return path.split(/[\\/]/).some((segment) => segment === "." || segment === "..");
}

/**
 * The lexical checks every path gets before the filesystem is touched (D5 steps 2-4): absolute, within the
 * length cap, no NUL, not UNC or a device path, no `.`/`..` segment. Also used on a `cwd` (D9).
 */
export function checkCwdLexically(
	path: string | null | undefined,
): "relative_path" | "too_long" | "unc_path" | "dot_segment" | null {
	if (typeof path !== "string" || path.length === 0) return "relative_path";
	if (path.includes("\0")) return "relative_path";
	if (path.length > MAX_TRANSCRIPT_PATH_LENGTH) return "too_long";
	if (!looksAbsolute(path)) return "relative_path";
	if (isUnc(path)) return "unc_path";
	if (hasDotSegment(path)) return "dot_segment";
	return null;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The whole basename a session's transcript must have (D4). */
export function transcriptNameMatches(
	agentType: AgentType,
	sessionId: string,
	basename: string,
): boolean {
	if (agentType === "claude_code") return basename === `${sessionId}.jsonl`;
	if (agentType === "codex_cli") {
		const pattern = new RegExp(
			`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${escapeRegExp(sessionId)}\\.jsonl$`,
		);
		return pattern.test(basename);
	}
	return false;
}

function basenameOf(path: string, platform: NodeJS.Platform): string {
	const segments = splitSegments(path, platform);
	return segments.at(-1) ?? "";
}

function isUnder(segments: string[], rootSegments: string[], platform: NodeJS.Platform): boolean {
	if (segments.length <= rootSegments.length) return false;
	const fold = foldsCase(platform);
	for (let i = 0; i < rootSegments.length; i++) {
		const a = fold ? segments[i].toLowerCase() : segments[i];
		const b = fold ? rootSegments[i].toLowerCase() : rootSegments[i];
		if (a !== b) return false;
	}
	return true;
}

function underAnyRoot(
	path: string,
	roots: TranscriptRoot[],
	platform: NodeJS.Platform,
	forms: "either" | "real",
): boolean {
	const segments = splitSegments(path, platform);
	for (const root of roots) {
		if (
			forms === "either" &&
			isUnder(segments, splitSegments(root.configured, platform), platform)
		) {
			return true;
		}
		if (root.real && isUnder(segments, splitSegments(root.real, platform), platform)) return true;
	}
	return false;
}

export type TranscriptEnvironment = Readonly<Record<string, string | undefined>>;

export type ResolvedRoots = { roots: TranscriptRoots; key: string; codexHomeIgnored: boolean };

/**
 * The transcript directories on this machine (D4): Claude's config directory and the XDG one, and the Codex
 * home (its own `CODEX_HOME` when absolute) plus `~/.codex`. Resolved lazily and again every 60 s by the
 * worker; `key` changes when the set (or what the disk names it) changes.
 */
export async function resolveTranscriptRoots(i: {
	env: TranscriptEnvironment;
	home: string;
	fs?: Pick<TranscriptFs, "realpath">;
}): Promise<ResolvedRoots> {
	const fs = i.fs ?? realFs;
	const absoluteOr = (value: string | undefined, fallback: string) =>
		value && value.length > 0 && isAbsolute(value) ? value : fallback;

	const claudeDir = absoluteOr(i.env.CLAUDE_CONFIG_DIR, join(i.home, ".claude"));
	const xdgDir = absoluteOr(i.env.XDG_CONFIG_HOME, join(i.home, ".config"));
	const codexHome = resolveCodexHome(i.env, i.home);

	const configured: Record<"claude_code" | "codex_cli", string[]> = {
		claude_code: [join(claudeDir, "projects"), join(xdgDir, "claude", "projects")],
		codex_cli: [join(codexHome, "sessions")],
	};
	const defaultCodex = join(i.home, ".codex", "sessions");
	if (!configured.codex_cli.includes(defaultCodex)) configured.codex_cli.push(defaultCodex);

	const roots: TranscriptRoots = {};
	const keyParts: string[] = [];
	for (const agent of ["claude_code", "codex_cli"] as const) {
		const list: TranscriptRoot[] = [];
		for (const path of [...new Set(configured[agent])]) {
			let real: string | null = null;
			try {
				real = await fs.realpath(path);
			} catch {
				real = null;
			}
			list.push({ configured: path, real });
			keyParts.push(`${agent}\t${path}\t${real ?? "-"}`);
		}
		roots[agent] = list;
	}
	return { roots, key: keyParts.join("\n"), codexHomeIgnored: codexHomeIgnored(i.env) };
}

export type OpenTranscriptResult =
	| {
			ok: true;
			handle: TranscriptFile;
			dev: string;
			ino: string;
			size: number;
			realDir: string;
	  }
	| { ok: false; kind: "policy"; reason: TranscriptPolicyReason }
	| { ok: false; kind: "operational"; reason: TranscriptOperationalReason };

const policy = (reason: TranscriptPolicyReason): OpenTranscriptResult => ({
	ok: false,
	kind: "policy",
	reason,
});
const operational = (reason: TranscriptOperationalReason): OpenTranscriptResult => ({
	ok: false,
	kind: "operational",
	reason,
});

const isGone = (err: unknown) => {
	const code = (err as { code?: string }).code;
	return code === "ENOENT" || code === "ENOTDIR";
};

export async function openTranscript(i: {
	agentType: AgentType;
	sessionId: string;
	path: string;
	roots: TranscriptRoots;
	fs?: TranscriptFs;
	platform?: NodeJS.Platform;
	/** The uid files must belong to. Defaults to the process's own; absent on Windows (no check). */
	uid?: number | null;
}): Promise<OpenTranscriptResult> {
	const fs = i.fs ?? realFs;
	const platform = i.platform ?? process.platform;
	const uid = i.uid !== undefined ? i.uid : (process.getuid?.() ?? null);

	// 1. an agent type with no roots
	const roots = i.roots[i.agentType];
	if (!roots || roots.length === 0) return policy("no_parser");

	// 2-4. lexical, no filesystem
	const lexical = checkCwdLexically(i.path);
	if (lexical) return policy(lexical);

	// 5. under a root (configured or real form), by segments
	if (!underAnyRoot(i.path, roots, platform, "either")) return policy("outside_root");

	// 6. the given basename binds to the session
	if (!transcriptNameMatches(i.agentType, i.sessionId, basenameOf(i.path, platform))) {
		return policy("name_mismatch");
	}

	// 7. the real path: inside a root's real form, and its real name binds too (exact case)
	let real: string;
	try {
		real = await fs.realpath(i.path);
	} catch (err) {
		return operational(isGone(err) ? "missing" : "unreadable");
	}
	if (!underAnyRoot(real, roots, platform, "real")) return policy("outside_root");
	if (!transcriptNameMatches(i.agentType, i.sessionId, basenameOf(real, platform))) {
		return policy("name_mismatch");
	}

	// 8. a regular file, owned by this user
	let linkStat: StatBig;
	try {
		linkStat = await fs.lstat(real);
	} catch (err) {
		return operational(isGone(err) ? "missing" : "unreadable");
	}
	if (!linkStat.isFile()) return policy("not_regular_file");
	if (uid !== null && platform !== "win32" && Number(linkStat.uid) !== uid) {
		return policy("not_owner");
	}

	// 9. open without following a link, and check it is the file that was judged
	let handle: FileHandle;
	try {
		handle = await fs.open(real, OPEN_FLAGS);
	} catch (err) {
		return operational(isGone(err) ? "missing" : "unreadable");
	}
	try {
		const opened = await fs.fstat(handle);
		if (!opened.isFile() || opened.dev !== linkStat.dev || opened.ino !== linkStat.ino) {
			await handle.close().catch(() => undefined);
			return operational("changed_while_opening");
		}
		// a second hard link may name a file outside every root: provenance can't be proved, so refuse it
		if (opened.nlink !== undefined && BigInt(opened.nlink) > 1n) {
			await handle.close().catch(() => undefined);
			return policy("multiple_links");
		}
		// 10. the judged name still names the opened file (M2): a parent directory swapped for a link between
		// the realpath and the open would otherwise leave us holding a file nobody judged.
		const after = await verifyAfterOpen({ fs, handle, real, roots, i, platform });
		if (after) {
			await handle.close().catch(() => undefined);
			return after;
		}
		return {
			ok: true,
			handle,
			dev: opened.dev.toString(),
			ino: opened.ino.toString(),
			size: Number(opened.size),
			realDir: dirname(real),
		};
	} catch {
		await handle.close().catch(() => undefined);
		return operational("unreadable");
	}
}

/** Null when the opened descriptor still names `real`; else the refusal. Re-runs the root and name checks. */
async function verifyAfterOpen(v: {
	fs: TranscriptFs;
	handle: FileHandle;
	real: string;
	roots: TranscriptRoot[];
	i: { agentType: AgentType; sessionId: string };
	platform: NodeJS.Platform;
}): Promise<OpenTranscriptResult | null> {
	let again: string;
	try {
		again = await v.fs.realpath(v.real);
	} catch {
		return operational("changed_while_opening");
	}
	if (again !== v.real) return operational("changed_while_opening");
	if (v.fs.fdPath) {
		const viaFd = await v.fs.fdPath(v.handle.fd).catch(() => null);
		if (viaFd !== null && viaFd !== v.real) return operational("changed_while_opening");
	}
	if (!underAnyRoot(again, v.roots, v.platform, "real")) return policy("outside_root");
	if (!transcriptNameMatches(v.i.agentType, v.i.sessionId, basenameOf(again, v.platform))) {
		return policy("name_mismatch");
	}
	return null;
}
