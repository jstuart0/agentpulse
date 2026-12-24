/**
 * The server's read-only view of this machine's exclude rules (AGEN-163, D9). The transcript sync is a sender
 * like the relay and the supervisor, so it judges the same `~/.agentpulse/exclude` file, but it only reads it:
 * it never writes the invalid-rules marker (that belongs to the senders that own the file's state). The file is
 * parsed again only when `excludeRulesSignature` changes, so a tick costs two `stat` calls.
 */
import { existsSync } from "node:fs";
import {
	type LoadExcludeRulesResult,
	evaluateExclusion,
	excludeRulesSignature,
	loadExcludeRules,
} from "../../shared/exclude-rules.js";
import { checkCwdLexically } from "./transcript-path.js";

export type RulesState = "none" | "ok" | "invalid";

/**
 * - `allowed`: no rule matches (or there are no rules);
 * - `excluded`: a rule matched. Sticky for the session;
 * - `undecided`: the directory can't be judged (`no_cwd`, or it fails the lexical checks). Not sticky;
 * - `rules_invalid`: the rules file has an error, so nothing is read.
 */
export type RulesVerdict = "allowed" | "excluded" | "undecided" | "rules_invalid";

export type ServerRulesView = {
	/** Re-reads the rules when the file's signature changed. Call once per tick. */
	refresh(): RulesState;
	state(): RulesState;
	/** Counts every re-read, so a caller can tell the rules changed since it last looked (L2). */
	version(): number;
	/** The server's home, for the status line a manage caller sees. */
	home: string;
	judge(directory: string | null | undefined): RulesVerdict;
};

export function createServerRulesView(
	home: string,
	deps: {
		load?: (home: string) => LoadExcludeRulesResult;
		signature?: (home: string) => string;
	} = {},
): ServerRulesView {
	const load = deps.load ?? ((h: string) => loadExcludeRules(h));
	const signature = deps.signature ?? ((h: string) => excludeRulesSignature(h));
	let lastSignature: string | null = null;
	let version = 0;
	let loaded: LoadExcludeRulesResult = { state: "none", rules: [] };

	const refresh = (): RulesState => {
		const next = signature(home);
		if (next !== lastSignature) {
			lastSignature = next;
			loaded = load(home);
			version++;
		}
		return loaded.state;
	};

	return {
		home,
		refresh,
		state: () => loaded.state,
		version: () => version,
		judge(directory) {
			if (loaded.state === "invalid") return "rules_invalid";
			if (loaded.state === "none") return "allowed";
			if (checkCwdLexically(directory) !== null) return "undecided";
			const result = evaluateExclusion({ cwd: directory, skip: null, rules: loaded });
			if (result.reason === "path") return "excluded";
			if (result.reason === "no_cwd") return "undecided";
			if (result.reason === "rules_invalid") return "rules_invalid";
			return "allowed";
		},
	};
}

/**
 * Is this server running in a container? `/.dockerenv`, `/run/.containerenv`, or a Kubernetes service host.
 * A container's home is not the machine the transcripts come from, so its own (usually absent) exclude file
 * says nothing about them (`rules_home_mismatch`).
 */
export function detectContainer(env: Readonly<Record<string, string | undefined>>): boolean {
	return (
		existsSync("/.dockerenv") ||
		existsSync("/run/.containerenv") ||
		(env.KUBERNETES_SERVICE_HOST ?? "") !== ""
	);
}
