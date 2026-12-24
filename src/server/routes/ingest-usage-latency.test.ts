/** Statements a usage post costs beyond authenticating it, by who posts and what the session is (AGEN-164). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions, sessionUsage, managedSessions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");
const { _resetUsageLimitersForTest } = await import("./ingest.js");
const { countDbCalls } = await import("../test-utils/db-call-counter.js");
const { resetUsageCountersForTest } = await import("../services/session-usage-counters.js");

beforeAll(async () => {
	await initializeDatabase();
	(await import("./health.js")).markDbReady();
});
afterAll(async () => {
	(await import("./health.js"))._resetDbReadyForTest(false);
});
async function reset() {
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessionUsage);
	await getDb().delete(managedSessions);
	await getDb().delete(sessions);
	_resetUsageLimitersForTest();
	resetUsageCountersForTest();
}
beforeEach(reset);
afterEach(reset);

const body = (id: string) => ({
	session_id: id,
	usage: {
		v: 1,
		agent: "codex_cli",
		accounting: "openai",
		merge: "cumulative",
		models: [{ model: "gpt-5.5", runKey: "thread", input: 10, cachedInput: 2, output: 3 }],
	},
});
const send = (key: string, id: string) =>
	app.request("/api/v1/hooks/usage", {
		method: "POST",
		headers: (() => {
			const h = bearerHeaders(key, { "Content-Type": "application/json" });
			h.set("X-AgentPulse-Origin", "codex-observer");
			return h;
		})(),
		body: JSON.stringify(body(id)),
	});

/** Statements the post costs beyond the same request failing after authentication. */
async function cost(key: string, id: string): Promise<number> {
	const auth = await countDbCalls(async () => {
		await app.request("/api/v1/hooks/usage", {
			method: "POST",
			headers: bearerHeaders(key),
			body: "x",
		});
	});
	_resetUsageLimitersForTest();
	const total = await countDbCalls(async () => {
		const res = await send(key, id);
		await res.json();
	});
	return total - auth;
}

async function seedSession(id: string, over: Record<string, unknown> = {}) {
	await getDb()
		.insert(sessions)
		.values({ sessionId: id, agentType: "codex_cli", cwd: "/w", ...over });
}

// One extra statement on Postgres: the advisory lock.
const PG = 1;
const extra = (await import("../config.js")).config.dialect === "postgres" ? PG : 0;

describe("usage post statement budgets", () => {
	test("solo, the session's own recorded key: at most 5", async () => {
		const k = await seedKey("lat-own", ["ingest"]);
		await seedSession("l-own", { ingestKeyId: k.id });
		expect(await cost(k.key, "l-own")).toBeLessThanOrEqual(5 + extra);
	});
	test("solo, another key: at most 6", async () => {
		const k = await seedKey("lat-foreign", ["ingest"]);
		const other = await seedKey("lat-other", ["ingest"]);
		await seedSession("l-foreign", { ingestKeyId: other.id });
		expect(await cost(k.key, "l-foreign")).toBeLessThanOrEqual(6 + extra);
	});
	test("team, a foreign key on an owned session: at most 6", async () => {
		await setStoredMode("team");
		const owner = await seedLocalUser("lat-owner");
		const stranger = await seedLocalUser("lat-stranger");
		const k = await seedKey("lat-team", ["ingest"], stranger.id);
		await seedSession("l-team", { ownerUserId: owner.id });
		expect(await cost(k.key, "l-team")).toBeLessThanOrEqual(6 + extra);
	});
	test("team, an ownerless session posted by its own recorded key: at most 5", async () => {
		await setStoredMode("team");
		const k = await seedKey("lat-svc", ["ingest"]);
		await seedSession("l-null", { ingestKeyId: k.id });
		expect(await cost(k.key, "l-null")).toBeLessThanOrEqual(5 + extra);
	});
});
