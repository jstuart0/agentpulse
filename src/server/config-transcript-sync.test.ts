import { afterEach, describe, expect, test } from "bun:test";
import "./db/__test_db.js";
import { config, parseTranscriptSyncSetting } from "./config.js";

const KEY = "AGENTPULSE_TRANSCRIPT_SYNC";
const original = process.env[KEY];
afterEach(() => {
	if (original === undefined) Reflect.deleteProperty(process.env, KEY);
	else process.env[KEY] = original;
});

describe("AGENTPULSE_TRANSCRIPT_SYNC", () => {
	test("unset, empty and auto are auto", () => {
		for (const raw of [undefined, "", "  ", "auto", "AUTO"]) {
			expect(parseTranscriptSyncSetting(raw)).toEqual({ setting: "auto", invalidValue: null });
		}
	});

	test("on, true, 1 and yes are on, trimmed and case-insensitive", () => {
		for (const raw of ["on", "ON", "true", "1", "yes", " Yes "]) {
			expect(parseTranscriptSyncSetting(raw)).toEqual({ setting: "on", invalidValue: null });
		}
	});

	test("off, false and 0 are off with nothing to warn about", () => {
		for (const raw of ["off", "Off", "false", "0"]) {
			expect(parseTranscriptSyncSetting(raw)).toEqual({ setting: "off", invalidValue: null });
		}
	});

	test("anything else is off, and the value is recorded cleaned and at most 64 characters", () => {
		expect(parseTranscriptSyncSetting("maybe")).toEqual({ setting: "off", invalidValue: "maybe" });
		const long = parseTranscriptSyncSetting(`x\u0007y${"z".repeat(100)}`);
		expect(long.setting).toBe("off");
		expect(long.invalidValue?.length).toBe(64);
		expect(long.invalidValue?.startsWith("xy")).toBe(true);
	});

	test("config reads the environment on each access", () => {
		process.env[KEY] = "yes";
		expect(config.transcriptSync).toBe("on");
		expect(config.transcriptSyncInvalidValue).toBeNull();
		process.env[KEY] = "maybe";
		expect(config.transcriptSync).toBe("off");
		expect(config.transcriptSyncInvalidValue).toBe("maybe");
		Reflect.deleteProperty(process.env, KEY);
		expect(config.transcriptSync).toBe("auto");
	});
});
