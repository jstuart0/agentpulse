/** The ping's ui_layouts shape against its schema fixture, and a rejected ping (AGEN-188 phase 6, this side). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../db/__test_db.js";
import schema from "./__fixtures__/telemetry-ui-layouts.schema.json";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { uiLayoutCounters, uiLayoutReports, settings } = await import("../db/schema/index.js");
const telemetry = await import("./telemetry.js");
const svc = await import("./ui-layout-reports.js");

type Schema = typeof schema;

/** The subset of JSON Schema the fixture uses: type, required, minimum, additionalProperties. */
function violations(value: unknown, s: Schema = schema): string[] {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return ["not an object"];
	const out: string[] = [];
	const obj = value as Record<string, unknown>;
	for (const key of s.required) if (!(key in obj)) out.push(`missing ${key}`);
	for (const [key, v] of Object.entries(obj)) {
		const rule = (s.properties as Record<string, { type: string; minimum: number }>)[key];
		if (!rule) {
			if (s.additionalProperties === false) out.push(`unexpected ${key}`);
			continue;
		}
		if (typeof v !== "number" || !Number.isInteger(v)) out.push(`${key} is not an integer`);
		else if (v < rule.minimum) out.push(`${key} is below ${rule.minimum}`);
	}
	return out;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * What the collection worker's validateUiLayouts does to the field, copied from its rule in the schema's
 * description: null when it refuses the field, else what it keeps (floored, clamped to [0, x-worker-max]; an
 * optional count that is absent or not a finite number is dropped, the rest of the field is kept).
 */
function workerReads(raw: unknown): Record<string, number> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const src = raw as Record<string, unknown>;
	if (!schema["x-worker-required"].every((k) => isFiniteNumber(src[k]))) return null;
	const clamp = (n: number) => Math.min(Math.max(Math.floor(n), 0), schema["x-worker-max"]);
	const out: Record<string, number> = {};
	for (const k of [...schema["x-worker-required"], ...schema["x-worker-optional"]]) {
		const v = src[k];
		if (isFiniteNumber(v)) out[k] = clamp(v);
	}
	return out;
}
const workerAccepts = (raw: unknown) => workerReads(raw) !== null;

const savedFetch = globalThis.fetch;
const savedEnv = {
	dnt: process.env.DO_NOT_TRACK,
	tel: process.env.AGENTPULSE_TELEMETRY,
	field: process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS,
};

async function setting(key: string): Promise<unknown> {
	const [row] = await getDb().select().from(settings).where(eq(settings.key, key));
	return row?.value;
}
async function wipe() {
	await getDb().delete(uiLayoutReports);
	await getDb().delete(uiLayoutCounters);
	await getDb().delete(settings).where(eq(settings.key, "telemetry:last_error"));
	await getDb().delete(settings).where(eq(settings.key, "telemetry:last_success_at"));
	await getDb().delete(settings).where(eq(settings.key, "telemetry:first_boot_sent_at"));
}

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	Reflect.deleteProperty(process.env, "DO_NOT_TRACK");
	Reflect.deleteProperty(process.env, "AGENTPULSE_TELEMETRY");
	Reflect.deleteProperty(process.env, "AGENTPULSE_TELEMETRY_UI_LAYOUTS");
	await wipe();
});
afterEach(() => {
	globalThis.fetch = savedFetch;
});
afterAll(async () => {
	for (const [k, v] of [
		["DO_NOT_TRACK", savedEnv.dnt],
		["AGENTPULSE_TELEMETRY", savedEnv.tel],
		["AGENTPULSE_TELEMETRY_UI_LAYOUTS", savedEnv.field],
	] as const) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	await wipe();
});

describe("the ping's ui_layouts field", () => {
	test("what collectPing emits satisfies the schema, and the worker reads it", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "load" });
		await svc.recordUiLayout({ identity: "b", layout: "classic", reason: "switch" });
		const ping = await telemetry.collectPing();
		expect(ping.ui_layouts).toBeDefined();
		expect(violations(ping.ui_layouts)).toEqual([]);
		expect(workerAccepts(ping.ui_layouts)).toBe(true);
		expect(Object.keys(ping.ui_layouts as object).sort()).toEqual(
			Object.keys(schema.properties).sort(),
		);
		expect(ping.ui_layouts).toMatchObject({ current: 1, classic: 1, switched_to_classic: 1 });
	});

	test("list_status and list_tree count Current identities by session list, and a report that didn't say counts in neither", async () => {
		const rec = (
			identity: string,
			layout: "current" | "classic",
			sessionList?: "status" | "tree",
		) => svc.recordUiLayout({ identity, layout, reason: "load", sessionList });
		await rec("s1", "current", "status");
		await rec("s2", "current", "status");
		await rec("t1", "current", "tree");
		await rec("n1", "current");
		await rec("c1", "classic");
		await rec("c2", "classic", "tree"); // Classic never carries a list
		const ping = await telemetry.collectPing();
		expect(ping.ui_layouts).toEqual({
			current: 4,
			classic: 2,
			switched_to_classic: 0,
			list_status: 2,
			list_tree: 1,
			window_days: 30,
		});
		expect(violations(ping.ui_layouts)).toEqual([]);
		expect(workerReads(ping.ui_layouts)).toMatchObject({ list_status: 2, list_tree: 1 });
		// Switching list on the same identity moves it; switching to Classic clears it.
		await rec("s1", "current", "tree");
		await rec("t1", "classic");
		expect(await svc.readUiLayoutCounts()).toMatchObject({ list_status: 1, list_tree: 1 });
	});

	test("the worker rule: the two list counts are optional, clamped, and a malformed one is dropped without refusing the field", () => {
		const base = { current: 1, classic: 2, switched_to_classic: 0, window_days: 30 };
		expect(workerReads(base)).toEqual({ current: 1, classic: 2, switched_to_classic: 0 });
		expect(workerReads({ ...base, list_status: 3.9, list_tree: 5_000_000 })).toMatchObject({
			list_status: 3,
			list_tree: 1_000_000,
		});
		const malformed = workerReads({ ...base, list_status: "3", list_tree: null });
		expect(malformed).toEqual({ current: 1, classic: 2, switched_to_classic: 0 });
		expect(workerReads({ ...base, current: "1" })).toBeNull();
	});

	test("positive control: the validator refuses a missing count, a stray key and a fraction", () => {
		const ok = {
			current: 1,
			classic: 2,
			switched_to_classic: 0,
			list_status: 0,
			list_tree: 0,
			window_days: 30,
		};
		expect(violations(ok)).toEqual([]);
		expect(violations({ ...ok, classic: undefined })).not.toEqual([]);
		expect(violations({ ...ok, identity: "x" })).toEqual(["unexpected identity"]);
		expect(violations({ ...ok, current: 1.5 })).toEqual(["current is not an integer"]);
		expect(workerAccepts({ current: 1, classic: 2 })).toBe(false);
	});

	test("the field leaves the ping while the field flag is off", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "load" });
		process.env.AGENTPULSE_TELEMETRY_UI_LAYOUTS = "off";
		expect((await telemetry.collectPing()).ui_layouts).toBeUndefined();
	});
});

describe("a ping the collection worker rejects", () => {
	async function snapshotElsewhere() {
		return {
			success: await setting("telemetry:last_success_at"),
			firstBoot: await setting("telemetry:first_boot_sent_at"),
			reports: (await getDb().select().from(uiLayoutReports)).length,
		};
	}

	test("a non-2xx answer records last_error and moves neither the success time, the first-boot marker nor the layout data", async () => {
		await svc.recordUiLayout({ identity: "a", layout: "current", reason: "load" });
		const before = await snapshotElsewhere();
		globalThis.fetch = (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch;

		const result = await telemetry.sendTelemetryNow();

		expect(result).toEqual({ ok: false, error: "Telemetry endpoint returned 400" });
		expect(await setting("telemetry:last_error")).toBe("Telemetry endpoint returned 400");
		expect(await snapshotElsewhere()).toEqual(before);
		expect(before.success).toBeUndefined();
		expect(before.firstBoot).toBeUndefined();
	});

	test("a refused connection is recorded the same way, and the next accepted ping clears the error and marks the first boot", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connect refused");
		}) as unknown as typeof fetch;
		expect(await telemetry.sendTelemetryNow()).toEqual({ ok: false, error: "connect refused" });
		expect(await setting("telemetry:last_error")).toBe("connect refused");

		globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
		expect(await telemetry.sendTelemetryNow()).toEqual({ ok: true });
		expect(await setting("telemetry:last_error")).toBeUndefined();
		expect(await setting("telemetry:last_success_at")).toBeDefined();
		expect(await setting("telemetry:first_boot_sent_at")).toBeDefined();
	});

	test("the diagnostics report the error and no success", async () => {
		globalThis.fetch = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
		await telemetry.sendTelemetryNow();
		const diag = await telemetry.getTelemetryDiagnostics();
		expect(diag.lastError).toBe("Telemetry endpoint returned 503");
		expect(diag.lastSuccessAt).toBeNull();
	});
});
