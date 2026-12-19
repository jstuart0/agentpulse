import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { PrelaunchAction } from "../../shared/types.js";
import { childEnv } from "./own-trust-env.js";

export type PrelaunchErrorCode =
	| "path_not_absolute"
	| "path_traversal_rejected"
	| "path_outside_trusted_roots"
	| "symlink_rejected"
	| "path_not_empty"
	| "permission_denied"
	| "disk_full"
	| "git_init_failed"
	| "claude_md_write_failed"
	| "claude_md_sha_mismatch"
	| "claude_md_path_invalid"
	| "clone_url_invalid"
	| "clone_scheme_disallowed"
	| "clone_credentials_in_url"
	| "clone_target_exists"
	| "clone_failed"
	| "clone_timeout";

const SCP_LIKE_URL = /^[\w.-]+@[\w.-]+:[\w./~-]+$/;
const DEFAULT_CLONE_TIMEOUT_SECONDS = 300;

export class PrelaunchError extends Error {
	readonly code: PrelaunchErrorCode;
	readonly path?: string;
	readonly cause?: unknown;
	constructor(code: PrelaunchErrorCode, message: string, path?: string, cause?: unknown) {
		super(message);
		this.name = "PrelaunchError";
		this.code = code;
		this.path = path;
		this.cause = cause;
	}

	toJSON() {
		return { code: this.code, path: this.path ?? null, message: this.message };
	}
}

export interface PrelaunchExecutionContext {
	trustedRoots: string[];
	logProgress?: (msg: string) => void;
	logWarning?: (msg: string) => void;
}

export interface ResolvedTrustedRoot {
	original: string;
	resolved: string;
}

/** Expand a leading `~` against the supervisor's own home directory. */
export function expandTilde(input: string): string {
	if (input === "~") return homedir();
	if (input.startsWith("~/")) return `${homedir()}${input.slice(1)}`;
	return input;
}

/** Resolve trusted roots through their realpaths so symlink-based aliases match. */
export async function resolveTrustedRoots(roots: string[]): Promise<ResolvedTrustedRoot[]> {
	const resolved: ResolvedTrustedRoot[] = [];
	for (const root of roots) {
		const expanded = expandTilde(root);
		const absolute = isAbsolute(expanded) ? expanded : resolve(expanded);
		try {
			resolved.push({ original: root, resolved: await realpath(absolute) });
		} catch {
			// Non-existent trusted roots are still valid as a prefix check fallback;
			// keep the absolute form so we don't silently accept paths under a
			// missing root.
			resolved.push({ original: root, resolved: absolute });
		}
	}
	return resolved;
}

/** True iff `child` is `parent` or a descendant of it (path-segment aware). */
export function isPathInside(child: string, parent: string): boolean {
	if (child === parent) return true;
	const withSep = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return child.startsWith(withSep);
}

export function isUnderAnyRoot(candidate: string, roots: ResolvedTrustedRoot[]): boolean {
	return roots.some((root) => isPathInside(candidate, root.resolved));
}

/**
 * True if `candidate` is either *under* a trusted root or a *parent* of one.
 * Used during symlink validation: an ancestor symlink whose realpath is
 * `/private/var` is acceptable when a trusted root realpath is
 * `/private/var/folders/.../trusted`, because following the symlink keeps the
 * walk on a trusted trajectory. A symlink to `/etc` would not be — it's
 * neither under a trusted root nor a parent of one.
 */
export function isOnTrustedTrajectory(candidate: string, roots: ResolvedTrustedRoot[]): boolean {
	for (const root of roots) {
		if (isPathInside(candidate, root.resolved)) return true;
		if (isPathInside(root.resolved, candidate)) return true;
	}
	return false;
}

/**
 * Walk every existing ancestor of `target`. For each one that is a symlink,
 * resolve it and require the target to land under a trusted root. A symlink
 * whose realpath is still under a trusted root is allowed (e.g. macOS
 * `/var → /private/var`).
 */
export async function rejectEscapingSymlinks(
	target: string,
	roots: ResolvedTrustedRoot[],
): Promise<void> {
	const segments = target.split(sep).filter((s) => s.length > 0);
	let cursor: string = sep;
	for (let i = 0; i < segments.length; i++) {
		cursor = i === 0 ? `${sep}${segments[0]}` : `${cursor}${sep}${segments[i]}`;
		let stat: Awaited<ReturnType<typeof lstat>>;
		try {
			stat = await lstat(cursor);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return; // remaining segments don't exist yet
			if (code === "EACCES" || code === "EPERM") {
				throw new PrelaunchError(
					"permission_denied",
					`Cannot inspect ancestor ${cursor}: permission denied.`,
					cursor,
					err,
				);
			}
			throw err;
		}
		if (stat.isSymbolicLink()) {
			let realTarget: string;
			try {
				realTarget = await realpath(cursor);
			} catch (err) {
				throw new PrelaunchError(
					"symlink_rejected",
					`Symlink at ${cursor} could not be resolved.`,
					cursor,
					err,
				);
			}
			if (!isOnTrustedTrajectory(realTarget, roots)) {
				throw new PrelaunchError(
					"symlink_rejected",
					`Symlink at ${cursor} resolves outside trusted roots (target: ${realTarget}).`,
					cursor,
				);
			}
		}
	}
}

/**
 * Walk up the path until we find an ancestor that exists, then realpath it and
 * append the not-yet-existing tail. This gives us a canonical, symlink-resolved
 * form even when the leaf (and possibly several intermediate dirs) hasn't been
 * created yet.
 */
export async function realpathOfDeepestExistingAncestor(target: string): Promise<string> {
	const segments = target.split(sep).filter((s) => s.length > 0);
	for (let depth = segments.length; depth > 0; depth--) {
		const candidate = sep + segments.slice(0, depth).join(sep);
		try {
			const real = await realpath(candidate);
			const tail = segments.slice(depth);
			return tail.length === 0 ? real : `${real}${sep}${tail.join(sep)}`;
		} catch {
			// keep walking up
		}
	}
	return target;
}

export async function pathExists(target: string): Promise<boolean> {
	try {
		await lstat(target);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

async function sha256Hex(text: string): Promise<string> {
	const data = new TextEncoder().encode(text);
	const digest = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function ensureDirectory(
	target: string,
	allowedArtifacts: ReadonlySet<string>,
): Promise<void> {
	if (await pathExists(target)) {
		const entries = await readdir(target);
		// Subset-match idempotency (bob §10.6): treat the dir as "empty enough"
		// when every entry is one of the artifacts this action would create
		// (.git/, CLAUDE.md). The per-step idempotency checks below then handle
		// the actual validation (e.g. SHA match for seed file).
		const stray = entries.filter((entry) => !allowedArtifacts.has(entry));
		if (stray.length > 0) {
			throw new PrelaunchError(
				"path_not_empty",
				`Target directory ${target} is not empty.`,
				target,
			);
		}
		return;
	}
	try {
		await mkdir(target, { recursive: true });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM") {
			throw new PrelaunchError(
				"permission_denied",
				`Cannot create ${target}: permission denied.`,
				target,
				err,
			);
		}
		if (code === "ENOSPC") {
			throw new PrelaunchError(
				"disk_full",
				`Cannot create ${target}: no space left on device.`,
				target,
				err,
			);
		}
		throw err;
	}
}

async function runGitInit(target: string): Promise<void> {
	const gitDir = `${target}${sep}.git`;
	if (await pathExists(gitDir)) return; // idempotent: prior run already initialised

	const proc = Bun.spawnSync({
		cmd: ["git", "init", "--quiet"],
		cwd: target,
		env: childEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr).trim() : "";
		throw new PrelaunchError(
			"git_init_failed",
			`git init failed in ${target}${stderr ? `: ${stderr}` : ""}.`,
			target,
		);
	}
}

export function isPlainFileName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= 255 &&
		name !== "." &&
		name !== ".." &&
		!/[\\/\0]/.test(name)
	);
}

async function writeSeedClaudeMd(
	dir: string,
	seed: { content: string; path: string; sha256: string },
	logWarning: ((msg: string) => void) | undefined,
): Promise<void> {
	// The seed file is a plain file name inside the directory: a separator or '..' would write
	// somewhere else (the content hash only says the content is what was asked for).
	if (!isPlainFileName(seed.path)) {
		throw new PrelaunchError(
			"claude_md_path_invalid",
			"The seed file name must be a plain file name with no path separators or '..'.",
			dir,
		);
	}
	const computed = await sha256Hex(seed.content);
	if (computed !== seed.sha256) {
		throw new PrelaunchError(
			"claude_md_sha_mismatch",
			"SHA-256 of supplied CLAUDE.md content does not match the expected digest.",
			dir,
		);
	}

	const targetPath = `${dir}${sep}${seed.path}`;
	if (await pathExists(targetPath)) {
		let existing: string;
		try {
			existing = await readFile(targetPath, "utf8");
		} catch (err) {
			throw new PrelaunchError(
				"claude_md_write_failed",
				`Failed to read existing CLAUDE.md at ${targetPath}.`,
				targetPath,
				err,
			);
		}
		const existingHash = await sha256Hex(existing);
		if (existingHash === seed.sha256) return; // idempotent: already written
		logWarning?.(
			`[prelaunch] CLAUDE.md at ${targetPath} differs from seed; leaving user content untouched.`,
		);
		return;
	}

	try {
		await writeFile(targetPath, seed.content, { encoding: "utf8" });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM") {
			throw new PrelaunchError(
				"permission_denied",
				`Cannot write ${targetPath}: permission denied.`,
				targetPath,
				err,
			);
		}
		if (code === "ENOSPC") {
			throw new PrelaunchError(
				"disk_full",
				`Cannot write ${targetPath}: no space left on device.`,
				targetPath,
				err,
			);
		}
		throw new PrelaunchError(
			"claude_md_write_failed",
			`Failed to write ${targetPath}.`,
			targetPath,
			err,
		);
	}
}

/**
 * Classify a `git clone` failure from its stderr stream into a recovery hint.
 * Order matters — auth/not-found/network checks come before generic so the
 * dashboard can render a more actionable message.
 */
export function classifyCloneStderr(stderr: string): {
	code: "clone_failed" | "disk_full";
	hint: string;
} {
	const text = stderr.toLowerCase();
	if (text.includes("authentication failed") || text.includes("could not read username")) {
		return {
			code: "clone_failed",
			hint: "git authentication failed — configure a credential helper or use a key-based remote",
		};
	}
	if (text.includes("repository not found") || text.includes(" 404")) {
		return {
			code: "clone_failed",
			hint: "git remote reports the repository was not found",
		};
	}
	if (text.includes("could not resolve host") || text.includes("name or service not known")) {
		return {
			code: "clone_failed",
			hint: "could not resolve git remote host — check network connectivity and DNS",
		};
	}
	if (text.includes("disk full") || text.includes("no space left")) {
		return { code: "disk_full", hint: "no space left on device while cloning" };
	}
	return { code: "clone_failed", hint: "git clone failed" };
}

interface CloneAttemptOutcome {
	exitCode: number | null;
	stderr: string;
	timedOut: boolean;
}

async function runGitClone(
	url: string,
	intoPath: string,
	branch: string | undefined,
	depth: number | undefined,
	timeoutSeconds: number,
): Promise<CloneAttemptOutcome> {
	const cmd: string[] = ["git", "clone"];
	if (branch !== undefined) cmd.push("--branch", branch);
	if (depth !== undefined && depth > 0) cmd.push("--depth", String(depth));
	cmd.push(url, intoPath);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
	let timedOut = false;
	let stderr = "";
	let exitCode: number | null = null;
	try {
		const proc = Bun.spawn({
			cmd,
			env: childEnv({ GIT_TERMINAL_PROMPT: "0" }),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			signal: controller.signal,
		});
		const stderrPromise = new Response(proc.stderr).text();
		exitCode = await proc.exited;
		stderr = await stderrPromise;
	} catch (err) {
		const name = (err as { name?: string }).name;
		if (name === "AbortError" || controller.signal.aborted) {
			timedOut = true;
		} else {
			throw err;
		}
	} finally {
		clearTimeout(timer);
	}
	return { exitCode, stderr, timedOut };
}

async function readOriginRemote(dir: string): Promise<string | null> {
	try {
		const proc = Bun.spawn({
			cmd: ["git", "remote", "get-url", "origin"],
			cwd: dir,
			env: childEnv(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = await new Response(proc.stdout).text();
		const exitCode = await proc.exited;
		if (exitCode !== 0) return null;
		return stdout.trim();
	} catch {
		return null;
	}
}

async function executeCloneRepo(
	action: Extract<PrelaunchAction, { kind: "clone_repo" }>,
	context: PrelaunchExecutionContext,
	roots: ResolvedTrustedRoot[],
): Promise<void> {
	const trimmedUrl = (action.url ?? "").trim();

	// Step 1: URL well-formed (parses or matches SCP-style ssh form).
	const isScpLike = SCP_LIKE_URL.test(trimmedUrl);
	let parsed: URL | null = null;
	if (!isScpLike) {
		if (trimmedUrl.length === 0) {
			throw new PrelaunchError("clone_url_invalid", "Clone URL is empty.");
		}
		try {
			parsed = new URL(trimmedUrl);
		} catch {
			throw new PrelaunchError(
				"clone_url_invalid",
				"Clone URL is not a valid URL or git@host:path SSH form.",
			);
		}
	}

	// Step 2: scheme must be https (the server's URL policy is the primary
	// gate — defense in depth). We additionally accept `file://` because the
	// server can opt into it (`allow_local_urls`), and rejecting it here
	// would silently break that opt-in. Everything else — SSH, SCP-form,
	// http, git:// — is refused at the supervisor.
	if (isScpLike) {
		throw new PrelaunchError(
			"clone_scheme_disallowed",
			"SSH-form git URLs are not accepted by this supervisor build.",
		);
	}
	const scheme = (parsed as URL).protocol.replace(/:$/, "").toLowerCase();
	if (scheme !== "https" && scheme !== "file") {
		throw new PrelaunchError(
			"clone_scheme_disallowed",
			`Clone scheme "${scheme}" is not allowed; only https:// (and file:// when permitted by server policy) are supported.`,
		);
	}

	// Step 3: no userinfo with a password embedded. Don't echo the URL — it
	// contains the secret we're rejecting.
	if ((parsed as URL).username !== "" || (parsed as URL).password !== "") {
		throw new PrelaunchError(
			"clone_credentials_in_url",
			"Clone URL contains embedded credentials; configure a git credential helper instead.",
		);
	}

	const expandedPath = expandTilde(action.intoPath);

	// Step 4: absolute path required (after ~ expansion).
	if (!isAbsolute(expandedPath)) {
		throw new PrelaunchError(
			"path_not_absolute",
			`Clone target path must be absolute: ${action.intoPath}`,
			action.intoPath,
		);
	}

	// Step 5: explicit `..` segment rejection.
	const rawSegments = expandedPath.split(sep);
	if (rawSegments.includes("..")) {
		throw new PrelaunchError(
			"path_traversal_rejected",
			`Clone target may not contain '..' segments: ${action.intoPath}`,
			action.intoPath,
		);
	}

	const normalised = resolve(expandedPath);

	// Step 7 (run before step 6 for the same reason scaffold does): symlink
	// rejection along the ancestor chain. The trusted-roots check uses the
	// realpath of the deepest existing ancestor.
	await rejectEscapingSymlinks(normalised, roots);

	// Step 6: trusted-roots prefix check via realpath-of-ancestor.
	const probedPath = await realpathOfDeepestExistingAncestor(normalised);
	if (!isUnderAnyRoot(probedPath, roots)) {
		throw new PrelaunchError(
			"path_outside_trusted_roots",
			`Clone target ${normalised} is not under any trusted root.`,
			normalised,
		);
	}

	// Step 8: idempotency / collision detection. Three cases:
	//  - target absent → proceed to clone
	//  - target has .git and origin matches → no-op success
	//  - anything else (different remote, or non-empty without .git) → throw
	const existed = await pathExists(normalised);
	let createdByThisRun = false;
	if (existed) {
		const gitDirExists = await pathExists(`${normalised}${sep}.git`);
		if (gitDirExists) {
			const existingRemote = await readOriginRemote(normalised);
			if (existingRemote !== null && existingRemote === trimmedUrl) {
				context.logProgress?.(`clone target ${normalised} already cloned from ${trimmedUrl}`);
				if (action.seedClaudeMd) {
					await writeSeedClaudeMd(normalised, action.seedClaudeMd, context.logWarning);
				}
				return;
			}
			throw new PrelaunchError(
				"clone_target_exists",
				`Clone target ${normalised} already contains a git repository with a different origin.`,
				normalised,
			);
		}
		const entries = await readdir(normalised);
		if (entries.length > 0) {
			throw new PrelaunchError(
				"clone_target_exists",
				`Clone target ${normalised} exists and is not empty.`,
				normalised,
			);
		}
		// existing empty dir is fine — git clone will populate it; we did NOT
		// create it, so cleanup-on-failure must NOT remove it.
	}

	// Step 9: run `git clone` with timeout + GIT_TERMINAL_PROMPT=0.
	const timeoutSeconds = action.timeoutSeconds ?? DEFAULT_CLONE_TIMEOUT_SECONDS;
	const outcome = await runGitClone(
		trimmedUrl,
		normalised,
		action.branch,
		action.depth,
		timeoutSeconds,
	).catch((err) => {
		// Spawn-side errors (rare — bad cmd, OS denied) get surfaced as
		// generic clone_failed so we still go through cleanup.
		throw new PrelaunchError(
			"clone_failed",
			`git clone failed to start: ${err instanceof Error ? err.message : String(err)}`,
			normalised,
			err,
		);
	});

	if (outcome.timedOut || outcome.exitCode === null) {
		if (!existed) await safeRemove(normalised);
		throw new PrelaunchError(
			"clone_timeout",
			`git clone exceeded ${timeoutSeconds}s timeout.`,
			normalised,
		);
	}

	if (outcome.exitCode !== 0) {
		const cleaned = !existed && (await pathExists(normalised));
		if (cleaned) await safeRemove(normalised);
		const classified = classifyCloneStderr(outcome.stderr);
		const trailer = outcome.stderr.trim().split("\n").slice(-1)[0]?.trim();
		throw new PrelaunchError(
			classified.code,
			`${classified.hint}${trailer ? ` (${trailer})` : ""}`,
			normalised,
		);
	}

	if (!existed) createdByThisRun = true;
	void createdByThisRun; // tracked for symmetry; success path needs no cleanup
	context.logProgress?.(`cloned ${trimmedUrl} into ${normalised}`);

	// Step 10: optional CLAUDE.md seed (idempotent, non-clobbering — same as
	// scaffold). Reuses the shared writer so the SHA-mismatch and warn-on-
	// difference semantics stay identical.
	if (action.seedClaudeMd) {
		await writeSeedClaudeMd(normalised, action.seedClaudeMd, context.logWarning);
		context.logProgress?.(`wrote ${action.seedClaudeMd.path} in ${normalised}`);
	}
}

async function safeRemove(target: string): Promise<void> {
	try {
		await rm(target, { recursive: true, force: true });
	} catch {
		// best-effort cleanup; the original error is the one we're reporting
	}
}

async function executeScaffoldWorkArea(
	action: Extract<PrelaunchAction, { kind: "scaffold_workarea" }>,
	context: PrelaunchExecutionContext,
	roots: ResolvedTrustedRoot[],
): Promise<void> {
	const expanded = expandTilde(action.path);

	// Step 1: absolute path required (after ~ expansion).
	if (!isAbsolute(expanded)) {
		throw new PrelaunchError(
			"path_not_absolute",
			`Path must be absolute: ${action.path}`,
			action.path,
		);
	}

	// Step 2: explicit `..` segment rejection — done on the raw input so the
	// signal is the malformed input, not what `path.normalize` would silently
	// "fix".
	const rawSegments = expanded.split(sep);
	if (rawSegments.includes("..")) {
		throw new PrelaunchError(
			"path_traversal_rejected",
			`Path may not contain '..' segments: ${action.path}`,
			action.path,
		);
	}

	const normalised = resolve(expanded);

	// Step 4 (run before step 3): symlink rejection along ancestor chain. The
	// trusted-roots check must use the realpath because platform aliases like
	// macOS's /var → /private/var cause a literal-prefix comparison to fail
	// even when the candidate is genuinely under a trusted root. Doing the
	// symlink walk first ensures we reject any escaping symlinks before
	// trusting the realpath for the prefix check.
	await rejectEscapingSymlinks(normalised, roots);

	// Step 3: trusted-roots prefix check using the realpath of the deepest
	// existing ancestor (so the literal-prefix comparison is platform-correct).
	const probedPath = await realpathOfDeepestExistingAncestor(normalised);
	if (!isUnderAnyRoot(probedPath, roots)) {
		throw new PrelaunchError(
			"path_outside_trusted_roots",
			`Path ${normalised} is not under any trusted root.`,
			normalised,
		);
	}

	// Step 5: mkdir -p (idempotent when target is empty *or* contains only the
	// artifacts this action would have produced — see §10.6).
	const allowedArtifacts = new Set<string>();
	if (action.gitInit) allowedArtifacts.add(".git");
	if (action.seedClaudeMd) allowedArtifacts.add(action.seedClaudeMd.path);
	await ensureDirectory(normalised, allowedArtifacts);
	context.logProgress?.(`scaffolded ${normalised}`);

	// Step 6: optional git init (idempotent).
	if (action.gitInit) {
		await runGitInit(normalised);
		context.logProgress?.(`git init ${normalised}`);
	}

	// Step 7: optional CLAUDE.md seed (idempotent + non-clobbering).
	if (action.seedClaudeMd) {
		await writeSeedClaudeMd(normalised, action.seedClaudeMd, context.logWarning);
		context.logProgress?.(`wrote ${action.seedClaudeMd.path} in ${normalised}`);
	}
}

/**
 * Execute a sequence of prelaunch actions for a launch. Throws `PrelaunchError`
 * on the first failure; the caller is expected to surface the structured error
 * back to the server so the dashboard can render a recovery affordance.
 *
 * Idempotent: re-running on a partially-completed scaffold does not double-
 * mkdir, double-git-init, or clobber an existing CLAUDE.md.
 */
export async function executePrelaunchActions(
	actions: PrelaunchAction[],
	context: PrelaunchExecutionContext,
): Promise<void> {
	if (!actions || actions.length === 0) return;
	const roots = await resolveTrustedRoots(context.trustedRoots);
	for (const action of actions) {
		switch (action.kind) {
			case "scaffold_workarea":
				await executeScaffoldWorkArea(action, context, roots);
				break;
			case "clone_repo":
				await executeCloneRepo(action, context, roots);
				break;
			default: {
				const exhaustive: never = action;
				throw new Error(
					`Unsupported prelaunch action kind: ${String((exhaustive as { kind?: unknown })?.kind)}`,
				);
			}
		}
	}
}
