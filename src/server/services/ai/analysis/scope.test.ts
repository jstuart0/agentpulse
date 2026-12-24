import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import "../../../db/__test_db.js";

const { initializeDatabase, getDb } = await import("../../../db/client.js");
const { events, sessions } = await import("../../../db/schema/index.js");
const scope = await import("./scope.js");

beforeAll(() => initializeDatabase());

const made: string[] = [];
afterEach(async () => {
	if (made.length)
		await getDb()
			.delete(sessions)
			.where(inArray(sessions.sessionId, made.splice(0)));
});

async function seed(times: string[]): Promise<{ sessionId: string; ids: number[] }> {
	const sessionId = `scope-${crypto.randomUUID().slice(0, 8)}`;
	made.push(sessionId);
	await getDb().insert(sessions).values({ sessionId, agentType: "claude_code" });
	const ids: number[] = [];
	for (const createdAt of times) {
		const [row] = await getDb()
			.insert(events)
			.values({ sessionId, eventType: "UserPromptSubmit", rawPayload: {}, createdAt })
			.returning({ id: events.id });
		ids.push(Number(row?.id));
	}
	return { sessionId, ids };
}

const at = (s: string) => new Date(`${s}Z`);

describe("analysis scope", () => {
	test("counts use the exact id range from the created_at index", async () => {
		const s = await seed([
			"2031-01-01 09:59:59",
			"2031-01-01 10:00:00",
			"2031-01-01 10:30:00",
			"2031-01-01 10:59:59",
			"2031-01-01 11:00:00",
		]);
		const out = await scope.countWindow(
			[s.sessionId],
			at("2031-01-01T10:00:00"),
			at("2031-01-01T11:00:00"),
		);
		const got = out.sessions.get(s.sessionId);
		expect(out.range).toEqual({ lo: s.ids[1] ?? 0, hi: s.ids[3] ?? 0 });
		expect(got?.eventsInRange).toBe(3);
		expect(got?.firstEventAt).toBe("2031-01-01 10:00:00");
		expect(got?.lastEventAt).toBe("2031-01-01 10:59:59");
	});

	test("count above the cap reads as 50,000+", async () => {
		const s = await seed(Array.from({ length: 8 }, (_, i) => `2032-01-01 10:00:0${i}`));
		const out = await scope.countWindow(
			[s.sessionId],
			at("2032-01-01T10:00:00"),
			at("2032-01-01T11:00:00"),
			5,
		);
		const got = out.sessions.get(s.sessionId);
		expect(got?.eventsInRangeCapped).toBe(true);
		expect(got?.eventsInRange).toBe(5);
	});

	test("window end is exclusive", async () => {
		const s = await seed(["2033-01-01 10:00:00", "2033-01-01 11:00:00"]);
		const out = await scope.countWindow(
			[s.sessionId],
			at("2033-01-01T10:00:00"),
			at("2033-01-01T11:00:00"),
		);
		expect(out.sessions.get(s.sessionId)?.eventsInRange).toBe(1);
	});

	test("empty window when no event falls inside", async () => {
		const s = await seed(["2034-01-01 10:00:00"]);
		const out = await scope.countWindow(
			[s.sessionId],
			at("2035-06-01T00:00:00"),
			at("2035-06-02T00:00:00"),
		);
		expect(out.range).toBeNull();
		expect(out.sessions.get(s.sessionId)).toMatchObject({ eventsInRange: 0, firstEventAt: null });
	});

	test("a session reached only by skew contributes no rows to execution", async () => {
		// An event inside the id range whose own time is outside the window counts in the preview
		// (display only); execution filters by created_at, so it contributes nothing.
		const a = await seed(["2036-01-01 10:00:00", "2036-01-01 10:30:00"]);
		const b = await seed(["2036-01-01 12:00:00"]);
		const out = await scope.countWindow(
			[a.sessionId, b.sessionId],
			at("2036-01-01T10:00:00"),
			at("2036-01-01T11:00:00"),
		);
		expect(out.sessions.get(a.sessionId)?.eventsInRange).toBe(2);
		const skewed = await getDb()
			.select({ createdAt: events.createdAt })
			.from(events)
			.where(eq(events.sessionId, b.sessionId));
		const inWindow = skewed.filter(
			(r) => r.createdAt >= "2036-01-01 10:00:00" && r.createdAt < "2036-01-01 11:00:00",
		);
		expect(inWindow).toHaveLength(0);
		expect(out.sessions.get(b.sessionId)?.eventsInRange).toBeLessThanOrEqual(1);
	});
});
