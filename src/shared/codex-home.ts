import { join } from "node:path";

/**
 * The one Codex home rule (AGEN-163, D16): `CODEX_HOME` counts only when it is non-empty and absolute,
 * otherwise the home is `<home>/.codex`. A relative value used to resolve against whatever directory a tool
 * happened to run in, so hooks and the observer could disagree about where Codex keeps its files.
 *
 * The same rule is written into every installer site and, because the relay is a single copied file that
 * can't import this module, inlined there as `relayCodexHome`; codex-home.test.ts holds them equal.
 */
export function isAbsoluteCodexHome(
	value: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (platform === "win32") {
		// Node calls `\\Codex` and `/Codex` absolute, but on Windows they depend on the current drive: only a
		// drive and a separator (`C:\`, `C:/`) or a UNC path (`\\server\share`) names one place.
		return /^([A-Za-z]:[\\/]|\\\\[^\\/])/.test(value);
	}
	return value.startsWith("/");
}

export function resolveCodexHome(
	env: Readonly<Record<string, string | undefined>>,
	home: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const value = env.CODEX_HOME;
	if (typeof value === "string" && value.length > 0 && isAbsoluteCodexHome(value, platform)) {
		return value;
	}
	return join(home, ".codex");
}

/** True when `CODEX_HOME` is set but ignored by `resolveCodexHome` (for the one warning line). */
export function codexHomeIgnored(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const value = env.CODEX_HOME;
	return typeof value === "string" && value.length > 0 && !isAbsoluteCodexHome(value, platform);
}
