/**
 * The real observer <-> server seam for usage (AGEN-164): the observer's scan feeds `POST /hooks/usage`
 * through `app.fetch`, neither side stubbed. Also the mixed-version cases: a server that has no usage route
 * is never sent one (the feature isn't offered), and an older observer simply never posts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import "../services/ai/__test_db.js";
import { createServerFeatures } from "../../supervisor/services/server-features.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage } = await import("../db/schema/index.js");
const { eq } = await import("drizzle-orm");
const { ingest, _resetUsageLimitersForTest } = await import("./ingest.js");
const { scanRolloutFiles } = await import("../../supervisor/services/codex-observer.js");
const { createUsageSender } = await import("../../supervisor/services/codex-usage-sender.js");
const { createUsageState } = await import("../../supervisor/services/usage-state.js");
const { NO_EXCLUDE_RULES } = await import(
	"../../supervisor/services/codex-observer-test-support.js"
);

const originalDisableAuth = config.disableAuth;
const app = new Hono();
app.route("/api/v1", ingest);
const fetchImpl = async (url: string | URL | Request, init?: RequestInit) =>
	app.fetch(new Request(url, init));

const FIXTURE = join(
	import.meta.dir,
	"../../supervisor/services/__fixtures__/codex-usage/rollout-synthetic.jsonl",
);
const dirs: string[] = [];
beforeAll(async () => {
	await initializeDatabase();
	config.disableAuth = true;
});
afterAll(() => {
	config.disableAuth = originalDisableAuth;
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function observe(features: string[], sessionId: string) {
	const dir = mkdtempSync(join(tmpdir(), "ap-usage-e2e-"));
	dirs.push(dir);
	const file = join(dir, `rollout-${sessionId}.jsonl`);
	copyFileSync(FIXTURE, file);
	// A fresh session id per test: the fixture's placeholder id rewritten.
	writeFileSync(file, (await Bun.file(file).text()).replaceAll("codex-usage-synth-1", sessionId));
	const state = createUsageState();
	state.bindServerFeatures(createServerFeatures(features));
	const sender = createUsageSender({ serverUrl: "http://x.test", apiKey: null, fetchImpl });
	_resetUsageLimitersForTest();
	await scanRolloutFiles([file], {
		state: { files: {} },
		callMapsByFile: new Map(),
		serverUrl: "http://x.test",
		apiKey: null,
		fetchImpl,
		homeDir: dir,
		rules: NO_EXCLUDE_RULES,
		usage: { sender, state },
		save: () => {},
	});
	await sender.idle();
}
const rowsOf = (id: string) =>
	getDb().select().from(sessionUsage).where(eq(sessionUsage.sessionId, id));

const DEADLINE_MS = 5_000;
/** Polls until `ready` holds or the deadline passes; the result says which. */
async function until(ready: () => Promise<boolean>): Promise<boolean> {
	const stopAt = Date.now() + DEADLINE_MS;
	while (Date.now() < stopAt) {
		if (await ready()) return true;
		await Bun.sleep(25);
	}
	return ready();
}
const sessionExists = async (id: string) =>
	(await getDb().select().from(sessions).where(eq(sessions.sessionId, id))).length > 0;

describe("observer to server", () => {
	test("a scan creates the session through hooks, then the usage lands in the table", async () => {
		const id = `e2e-usage-${crypto.randomUUID().slice(0, 8)}`;
		await observe(["session_usage"], id);
		// The hook posts create the session in the server's background: wait for the row, which is the only
		// thing the first usage post (retry:true until it exists) was waiting for. Each scan below starts from
		// a fresh state and sender, so it really re-sends.
		expect(await until(() => sessionExists(id)), "the hooks create the session").toBe(true);
		expect(
			await until(async () => {
				if ((await rowsOf(id)).length === 0) await observe(["session_usage"], id);
				return (await rowsOf(id)).length > 0;
			}),
			"usage lands once the session exists",
		).toBe(true);
		const rows = await rowsOf(id);
		expect(rows.map((r) => r.model).sort()).toEqual(["gpt-5.5", "gpt-5.5-codex"]);
		expect(rows.every((r) => r.source === "codex_observer")).toBe(true);
		await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	});
	test("against a server that doesn't offer session_usage nothing is posted to the usage route", async () => {
		const id = `e2e-usage-old-${crypto.randomUUID().slice(0, 8)}`;
		await observe([], id);
		await observe([], id);
		expect(await rowsOf(id)).toEqual([]);
		await getDb().delete(sessions).where(eq(sessions.sessionId, id));
	});
});
