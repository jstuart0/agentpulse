/**
 * How the supervisor's Codex rollout observer is configured (AGEN-163, D14-D18): the mode, where it reads, the
 * enrollment watch, the host features that describe all of it, and the shaping of a structural body. Kept apart
 * from the observer so the supervisor's capability builders can ask without loading the scan loop.
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCodexHome } from "../../shared/codex-home.js";
import {
	CODEX_NATIVE_HOOKS_SEEN,
	CODEX_OBSERVER_FULL,
	CODEX_OBSERVER_OFF,
	CODEX_OBSERVER_STRUCTURAL,
} from "../../shared/constants.js";
import { CODEX_NATIVE_MARKER_DIR } from "../../shared/hook-headers.js";
import { type EnrollmentWatch, createEnrollmentWatch } from "./codex-enrollment.js";
import { resumeWindowMsFromEnv } from "./codex-rollout-index.js";

export type CodexObserverMode = "full" | "structural" | "off";

/**
 * D15: trimmed and case-insensitive. Unset, empty, `on`, `full`, `true`, `1`, `yes` are full; `off`, `false`, `0`
 * are off; `structural` is structural; anything else is off, with the value (cleaned, at most 64 characters)
 * returned in `badValue` so one log line can name it.
 */
export function codexObserverMode(raw: string | undefined): {
	mode: CodexObserverMode;
	badValue?: string;
} {
	const value = (raw ?? "").trim().toLowerCase();
	if (["", "on", "full", "true", "1", "yes"].includes(value)) return { mode: "full" };
	if (["off", "false", "0"].includes(value)) return { mode: "off" };
	if (value === "structural") return { mode: "structural" };
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	const cleaned = (raw ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 64);
	return { mode: "off", badValue: cleaned };
}

/** `AGENTPULSE_CODEX_BACKFILL_DAYS`, as the observer reads it. */
export function backfillDaysFromEnv(env: Readonly<Record<string, string | undefined>>): number {
	return Math.max(0, Number.parseInt(env.AGENTPULSE_CODEX_BACKFILL_DAYS ?? "0", 10) || 0);
}

/**
 * A native-coverage marker older than this is evicted: the observer only looks at today's files plus the
 * backfill days, or files written within the resume window, plus a margin. It is also the window inside which
 * a marker counts as "native hooks seen" (D16), so there is one definition of recent.
 */
export function nativeMarkerMaxAgeMs(env: Readonly<Record<string, string | undefined>>): number {
	const backfillDays = backfillDaysFromEnv(env);
	const resumeMs = resumeWindowMsFromEnv(env as Record<string, string | undefined>);
	return (Math.max(backfillDays, Math.ceil(resumeMs / 86_400_000)) + 2) * 24 * 60 * 60 * 1000;
}

export interface ObserverOptions {
	mode: CodexObserverMode;
	/** Set when `AGENTPULSE_CODEX_OBSERVER` held something unrecognised (the mode is then `off`). */
	badValue?: string;
	/** The account home the observer's own files live under. */
	home: string;
	/** Where Codex keeps its files: an absolute `CODEX_HOME`, else `<home>/.codex`. */
	codexHome: string;
	sessionsRoot: string;
	/** The enrollment watch, in structural mode only. */
	enrollment?: EnrollmentWatch;
}

export function observerOptionsFromEnv(
	env: Readonly<Record<string, string | undefined>>,
	home: string = homedir(),
	log: (line: string) => void = (line) => console.log(line),
): ObserverOptions {
	const { mode, badValue } = codexObserverMode(env.AGENTPULSE_CODEX_OBSERVER);
	const codexHome = resolveCodexHome(env, home);
	return {
		mode,
		...(badValue !== undefined ? { badValue } : {}),
		home,
		codexHome,
		sessionsRoot: join(codexHome, "sessions"),
		...(mode === "structural" ? { enrollment: createEnrollmentWatch({ home, log }) } : {}),
	};
}

/**
 * Were Codex's own command hooks found on this machine (D16, D18)? Either the Codex hooks file under the Codex
 * home names AgentPulse, or a native-coverage marker was written within `maxAgeMs`. A shape check on a file the
 * installer wrote, not a promise about what Codex runs.
 */
export function codexNativeHooksSeen(
	home: string,
	codexHome: string,
	now: number,
	maxAgeMs: number,
): boolean {
	try {
		const hooksFile = join(codexHome, "hooks.json");
		if (
			existsSync(hooksFile) &&
			readFileSync(hooksFile, "utf8").toLowerCase().includes("agentpulse")
		) {
			return true;
		}
	} catch {}
	try {
		const dir = join(home, CODEX_NATIVE_MARKER_DIR);
		for (const name of readdirSync(dir)) {
			const stat = lstatSync(join(dir, name));
			if (stat.isFile() && now - stat.mtimeMs <= maxAgeMs) return true;
		}
	} catch {}
	return false;
}

/**
 * One log line for a structural host where Codex's own hooks are installed too (D16): the observer reports
 * structure only, but the hooks are a separate channel that reports full content. Null otherwise.
 */
export function structuralNativeHooksWarning(
	observer: Pick<ObserverOptions, "mode" | "home" | "codexHome">,
	env: Readonly<Record<string, string | undefined>>,
	now: number = Date.now(),
): string | null {
	if (observer.mode !== "structural") return null;
	if (!codexNativeHooksSeen(observer.home, observer.codexHome, now, nativeMarkerMaxAgeMs(env))) {
		return null;
	}
	return "[codex-observer] structural mode is on, but Codex's own hooks are installed on this machine and report full content; they are a separate channel and are not limited by structural mode";
}

/** D18: exactly one `codex_observer_*` string, plus `codex_native_hooks_seen` when they were found. */
export function codexObserverFeatures(
	env: Readonly<Record<string, string | undefined>>,
	home: string,
	now: number = Date.now(),
): string[] {
	const { mode } = codexObserverMode(env.AGENTPULSE_CODEX_OBSERVER);
	const features: string[] = [
		mode === "full"
			? CODEX_OBSERVER_FULL
			: mode === "structural"
				? CODEX_OBSERVER_STRUCTURAL
				: CODEX_OBSERVER_OFF,
	];
	if (codexNativeHooksSeen(home, resolveCodexHome(env, home), now, nativeMarkerMaxAgeMs(env))) {
		features.push(CODEX_NATIVE_HOOKS_SEEN);
	}
	return features;
}

/**
 * L3: the names a structural post may carry. Anything else is `other`: a tool name can be an MCP server's
 * (`mcp__acme_billing__q` names a customer's system) and a model name a fine-tune's (`ft:gpt-4o:acme:x`), and
 * a grammar alone would let both through.
 */
export const STRUCTURAL_OTHER = "other";
export const KNOWN_CODEX_TOOLS: ReadonlySet<string> = new Set([
	"shell",
	"local_shell",
	"exec_command",
	"write_stdin",
	"unified_exec",
	"container.exec",
	"apply_patch",
	"update_plan",
	"view_image",
	"web_search",
	"image_generation",
	"read_file",
	"list_dir",
	"grep_files",
	"js_repl",
	"plan",
]);
/** Model families, whole-name: `gpt-5`, `gpt-5-codex`, `gpt-4.1-mini`, `o3`, `o4-mini`, `codex-mini-latest`. No `:` and so no fine-tune ids. */
const KNOWN_MODEL =
	/^(?:gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*|o\d+(?:-[a-z0-9]+)*|codex-[a-z0-9]+(?:-[a-z0-9]+)*)$/;

function allowedTool(name: unknown): string {
	return typeof name === "string" && KNOWN_CODEX_TOOLS.has(name) ? name : STRUCTURAL_OTHER;
}
function allowedModel(name: unknown): string {
	return typeof name === "string" && name.length <= 64 && KNOWN_MODEL.test(name)
		? name
		: STRUCTURAL_OTHER;
}

const ID_GRAMMAR = /^[A-Za-z0-9_.:#-]{1,200}$/;

type BodyLike = {
	session_id: string;
	hook_event_name: string;
	model?: string;
	tool_name?: string;
	turn_id?: string;
	tool_use_id?: string;
};

/**
 * D14: what a structural post carries and nothing else: the thread id, the event name, and for an event that
 * has them the model (SessionStart only), the tool name, the turn id and the tool-use id, the model and tool name from a fixed allowlist (else `other`), the ids held to their
 * grammar. No text, no directory. Built by picking keys, never by deleting them, so a field a later change adds
 * to the full body can't leak into this one.
 */
export function structuralPayload<T extends BodyLike>(
	full: T,
): {
	session_id: string;
	hook_event_name: string;
	model?: string;
	tool_name?: string;
	turn_id?: string;
	tool_use_id?: string;
} {
	const body: ReturnType<typeof structuralPayload> = {
		session_id: full.session_id,
		hook_event_name: full.hook_event_name,
	};
	if (full.hook_event_name === "SessionStart" && typeof full.model === "string") {
		body.model = allowedModel(full.model);
	}
	if (full.tool_name !== undefined) body.tool_name = allowedTool(full.tool_name);
	if (typeof full.turn_id === "string" && ID_GRAMMAR.test(full.turn_id))
		body.turn_id = full.turn_id;
	if (typeof full.tool_use_id === "string" && ID_GRAMMAR.test(full.tool_use_id)) {
		body.tool_use_id = full.tool_use_id;
	}
	return body;
}
