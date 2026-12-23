import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_NATIVE_MARKER_DIR } from "../../shared/hook-headers.js";
import {
	codexNativeHooksSeen,
	codexObserverFeatures,
	codexObserverMode,
	observerOptionsFromEnv,
	structuralNativeHooksWarning,
} from "./codex-observer-mode.js";

describe("codexObserverMode (D15)", () => {
	test.each([undefined, "", "  ", "on", "full", "true", "1", "yes", "FULL", " On "])(
		"%p is full",
		(raw) => {
			expect(codexObserverMode(raw)).toEqual({ mode: "full" });
		},
	);

	test.each(["off", "false", "0", "OFF", " Off "])("%p is off with no complaint", (raw) => {
		expect(codexObserverMode(raw)).toEqual({ mode: "off" });
	});

	test("structural is structural, in any case", () => {
		expect(codexObserverMode("structural")).toEqual({ mode: "structural" });
		expect(codexObserverMode("STRUCTURAL ")).toEqual({ mode: "structural" });
	});

	test("anything else is off and names the value", () => {
		expect(codexObserverMode("maybe")).toEqual({ mode: "off", badValue: "maybe" });
	});

	test("the named value is cleaned of control characters and cut to 64", () => {
		const bad = codexObserverMode(`x\u001b[31m${"y".repeat(100)}`);
		expect(bad.mode).toBe("off");
		expect(bad.badValue).not.toContain("\u001b");
		expect(bad.badValue?.length).toBe(64);
	});
});

describe("observerOptionsFromEnv", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "ap-obs-mode-")));

	test("full reads <home>/.codex/sessions and has no enrollment", () => {
		const o = observerOptionsFromEnv({}, home, () => {});
		expect(o.mode).toBe("full");
		expect(o.sessionsRoot).toBe(join(home, ".codex", "sessions"));
		expect(o.enrollment).toBeUndefined();
	});

	test("structural carries an enrollment watch", () => {
		const o = observerOptionsFromEnv({ AGENTPULSE_CODEX_OBSERVER: "structural" }, home, () => {});
		expect(o.mode).toBe("structural");
		expect(o.enrollment?.current().state).toBe("none");
	});

	test("an absolute CODEX_HOME is used; a relative one is ignored", () => {
		expect(observerOptionsFromEnv({ CODEX_HOME: "/abs/c" }, home, () => {}).sessionsRoot).toBe(
			"/abs/c/sessions",
		);
		expect(observerOptionsFromEnv({ CODEX_HOME: "rel" }, home, () => {}).sessionsRoot).toBe(
			join(home, ".codex", "sessions"),
		);
	});

	test("an unrecognised value is off and keeps the value for the log line", () => {
		const o = observerOptionsFromEnv({ AGENTPULSE_CODEX_OBSERVER: "nope" }, home, () => {});
		expect(o.mode).toBe("off");
		expect(o.badValue).toBe("nope");
	});
});

describe("codexObserverFeatures (D18)", () => {
	function scratch() {
		return realpathSync(mkdtempSync(join(tmpdir(), "ap-obs-feat-")));
	}

	test.each([
		[undefined, "codex_observer_full"],
		["structural", "codex_observer_structural"],
		["off", "codex_observer_off"],
		["garbage", "codex_observer_off"],
	])("AGENTPULSE_CODEX_OBSERVER=%p advertises exactly %s", (raw, expected) => {
		const home = scratch();
		const features = codexObserverFeatures(
			raw === undefined ? {} : { AGENTPULSE_CODEX_OBSERVER: raw },
			home,
		);
		expect(features).toEqual([expected]);
		rmSync(home, { recursive: true, force: true });
	});

	test("a Codex hooks file naming AgentPulse adds codex_native_hooks_seen", () => {
		const home = scratch();
		mkdirSync(join(home, ".codex"));
		writeFileSync(join(home, ".codex", "hooks.json"), '{"command":"~/.agentpulse/bin/hook"}');
		expect(codexObserverFeatures({}, home)).toEqual([
			"codex_observer_full",
			"codex_native_hooks_seen",
		]);
		rmSync(home, { recursive: true, force: true });
	});

	test("a hooks file under a relative CODEX_HOME is not looked at", () => {
		const home = scratch();
		mkdirSync(join(home, "rel"));
		writeFileSync(join(home, "rel", "hooks.json"), "agentpulse");
		expect(codexObserverFeatures({ CODEX_HOME: "rel" }, home)).toEqual(["codex_observer_full"]);
		rmSync(home, { recursive: true, force: true });
	});

	test("a recent native marker counts, an old one does not", () => {
		const home = scratch();
		const dir = join(home, CODEX_NATIVE_MARKER_DIR);
		mkdirSync(dir, { recursive: true });
		const marker = join(dir, "thread-1");
		writeFileSync(marker, "");
		const now = Date.now();
		expect(codexNativeHooksSeen(home, join(home, ".codex"), now, 60_000)).toBe(true);
		const old = new Date(now - 10 * 60_000);
		utimesSync(marker, old, old);
		expect(codexNativeHooksSeen(home, join(home, ".codex"), now, 60_000)).toBe(false);
		rmSync(home, { recursive: true, force: true });
	});
});

describe("structuralNativeHooksWarning", () => {
	function hookedHome() {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "ap-obs-warn-")));
		mkdirSync(join(home, ".codex"));
		writeFileSync(join(home, ".codex", "hooks.json"), '{"command":"~/.agentpulse/bin/hook"}');
		return home;
	}

	test("a structural host with Codex's own hooks gets one line that names the separate channel", () => {
		const home = hookedHome();
		const observer = observerOptionsFromEnv(
			{ AGENTPULSE_CODEX_OBSERVER: "structural" },
			home,
			() => {},
		);
		const line = structuralNativeHooksWarning(observer, {});
		expect(line).toContain("separate channel");
		expect(line).toContain("report full content");
		rmSync(home, { recursive: true, force: true });
	});

	test("no line for full or off, or for a structural host without the hooks", () => {
		const home = hookedHome();
		for (const mode of ["full", "off"]) {
			const o = observerOptionsFromEnv({ AGENTPULSE_CODEX_OBSERVER: mode }, home, () => {});
			expect(structuralNativeHooksWarning(o, {})).toBeNull();
		}
		const bare = realpathSync(mkdtempSync(join(tmpdir(), "ap-obs-warn2-")));
		const o = observerOptionsFromEnv({ AGENTPULSE_CODEX_OBSERVER: "structural" }, bare, () => {});
		expect(structuralNativeHooksWarning(o, {})).toBeNull();
		rmSync(home, { recursive: true, force: true });
		rmSync(bare, { recursive: true, force: true });
	});

	test("supervisor/index.ts logs it before starting the observer", () => {
		const src = readFileSync(join(import.meta.dir, "..", "index.ts"), "utf8");
		expect(src).toMatch(/structuralNativeHooksWarning\(observer, process\.env\)/);
		expect(src.indexOf("structuralNativeHooksWarning(observer")).toBeLessThan(
			src.indexOf("startCodexObserver({"),
		);
	});
});
