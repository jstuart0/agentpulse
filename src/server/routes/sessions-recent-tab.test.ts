/**
 * GET /sessions?tab=recent&window= and the stats' recentCounts: the Completed tab
 * narrowed to a window of last activity, counted by the same predicate it lists.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../db/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	clearInstanceSettings,
	cookieHeadersFor,
	seedLocalUser,
} from "../test-utils/team-fixtures.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions } = await import("../db/schema/index.js");
const { app } = await import("../app.js");

beforeAll(async () => {
	await initializeDatabase();
});

async function reset() {
	await resetIdentityState();
	await clearInstanceSettings();
	await getDb().delete(sessions);
}
beforeEach(reset);
afterEach(reset);

const HOUR = 60 * 60 * 1000;

/** ISO with T and Z, as the writers store it. */
function iso(agoMs: number): string {
	return new Date(Date.now() - agoMs).toISOString();
}
/** `YYYY-MM-DD HH:MM:SS`, as the SQLite column default stores it. */
function spaced(agoMs: number): string {
	return iso(agoMs).slice(0, 19).replace("T", " ");
}

async function seed(rows: Array<{ id: string; at: string; status?: string; archived?: boolean }>) {
	await getDb()
		.insert(sessions)
		.values(
			rows.map((r) => ({
				sessionId: r.id,
				displayName: r.id,
				agentType: "claude_code",
				metadata: {},
				status: r.status ?? "completed",
				startedAt: r.at,
				lastActivityAt: r.at,
				endedAt: r.status === "active" ? null : r.at,
				isArchived: r.archived ?? false,
			})) as never,
		);
}

interface ListBody {
	sessions: Array<{ sessionId: string }>;
	total: number;
	error?: string;
	allowed?: string[];
	params?: string[];
}

let headers: Headers;

async function list(query: string) {
	const res = await app.request(`/api/v1/sessions?${query}`, { headers });
	return { status: res.status, body: (await res.json()) as ListBody };
}

async function stats() {
	const res = await app.request("/api/v1/sessions/stats", { headers });
	return (await res.json()) as {
		recentCounts: Record<string, number>;
		tabCounts: Record<string, number>;
	};
}

const ids = (body: ListBody) => body.sessions.map((s) => s.sessionId).sort();

describe("tab=recent", () => {
	beforeEach(async () => {
		headers = await cookieHeadersFor((await seedLocalUser("recent-me")).id);
		await seed([
			{ id: "r-1h", at: iso(HOUR) },
			// Stored in the column default's shape, an hour ago: still inside 24 hours.
			{ id: "r-2h-spaced", at: spaced(2 * HOUR) },
			{ id: "r-3d", at: iso(72 * HOUR) },
			{ id: "r-10d", at: spaced(240 * HOUR) },
			{ id: "r-60d", at: iso(1440 * HOUR) },
			{ id: "r-active", at: iso(HOUR), status: "active" },
			{ id: "r-archived", at: iso(HOUR), archived: true },
		]);
	});

	test("defaults to 24 hours and lists only finished, unarchived sessions in it", async () => {
		const res = await list("tab=recent");
		expect(res.status).toBe(200);
		expect(ids(res.body)).toEqual(["r-1h", "r-2h-spaced"]);
		expect(res.body.total).toBe(2);
	});

	test("each window widens the set, whichever shape the timestamp is stored in", async () => {
		expect(ids((await list("tab=recent&window=24h")).body)).toEqual(["r-1h", "r-2h-spaced"]);
		expect(ids((await list("tab=recent&window=7d")).body)).toEqual(["r-1h", "r-2h-spaced", "r-3d"]);
		expect(ids((await list("tab=recent&window=30d")).body)).toEqual([
			"r-10d",
			"r-1h",
			"r-2h-spaced",
			"r-3d",
		]);
		expect((await list("tab=completed")).body.total).toBe(5);
	});

	test("the card view answers the same set", async () => {
		expect(ids((await list("tab=recent&window=7d&view=card")).body)).toEqual([
			"r-1h",
			"r-2h-spaced",
			"r-3d",
		]);
	});

	test("stats count each window with the predicate the list uses", async () => {
		const body = await stats();
		expect(body.recentCounts).toEqual({ "24h": 2, "7d": 3, "30d": 4 });
		expect(body.tabCounts.completed).toBe(5);
		for (const window of ["24h", "7d", "30d"] as const) {
			expect((await list(`tab=recent&window=${window}`)).body.total).toBe(
				body.recentCounts[window],
			);
		}
	});

	test("an unknown window is a 400 naming the allowed ones", async () => {
		const res = await list("tab=recent&window=1y");
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_window");
		expect(res.body.allowed).toEqual(["24h", "7d", "30d"]);
	});

	test("window without tab=recent is refused rather than ignored", async () => {
		for (const query of ["window=7d", "tab=completed&window=7d"]) {
			const res = await list(query);
			expect(res.status).toBe(400);
			expect(res.body.error).toBe("unsupported_combination");
			expect(res.body.params).toEqual(["window", "tab"]);
		}
	});

	test("recent with status or operational is refused", async () => {
		const res = await list("tab=recent&operational=idle");
		expect(res.status).toBe(400);
		expect(res.body.params).toEqual(["tab", "operational"]);
	});
});
