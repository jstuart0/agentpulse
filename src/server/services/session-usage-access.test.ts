/** The read rule in two forms (AGEN-164, Decision 10): the function and the SQL condition agree over a matrix. */
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import "../db/__test_db.js";
import type { Actor } from "../auth/actor.js";

const { initializeDatabase, getDb } = await import("../db/client.js");
const { sessions } = await import("../db/schema/index.js");
const { executeRows } = await import("../db/sql-helpers.js");
const { canReadUsage, usageReadCondition } = await import("./session-usage-access.js");

beforeAll(() => initializeDatabase());

const ME = "u-me";
const actors: Array<[string, Actor]> = [
	["none", { userId: ME, label: "supervisor", mode: "team", role: "none" }],
	["solo user", { userId: ME, label: "user", mode: "solo", role: "member" }],
	["solo no-user", { userId: null, label: "anonymous", mode: "solo", role: "admin" }],
	["team admin", { userId: ME, label: "user", mode: "team", role: "admin" }],
	["team member", { userId: ME, label: "user", mode: "team", role: "member" }],
	["team no-user", { userId: null, label: "api_key", mode: "team", role: "member" }],
	["unknown-mode member", { userId: ME, label: "user", role: "member" }],
];
const rows: Array<[string, string | null]> = [
	["own", ME],
	["other owner", "u-other"],
	["unowned", null],
];

describe("the matrix", () => {
	test("population floor: 7 actors x 3 rows", () => {
		expect(actors.length * rows.length).toBe(21);
	});
	test("named cell: team member x other owner is false", () => {
		const member = actors.find(([n]) => n === "team member")?.[1] as Actor;
		expect(canReadUsage(member, { ownerUserId: "u-other" })).toBe(false);
	});
	test("the function and the executed SQL condition agree in every cell", async () => {
		const ids = rows.map(
			([name]) => `acc-${name.replace(" ", "-")}-${crypto.randomUUID().slice(0, 5)}`,
		);
		for (const [i, [, owner]] of rows.entries()) {
			await getDb()
				.insert(sessions)
				.values({ sessionId: ids[i] as string, agentType: "codex_cli", ownerUserId: owner });
		}
		try {
			for (const [actorName, actor] of actors) {
				const condition = usageReadCondition(actor);
				let visible: string[];
				if (condition === "none") visible = [];
				else if (condition === "all") visible = ids;
				else {
					const found = await executeRows<{ session_id: string }>(
						getDb(),
						sql`SELECT session_id FROM ${sessions} WHERE ${inArray(sessions.sessionId, ids)} AND ${condition}`,
					);
					visible = found.map((r) => r.session_id);
				}
				for (const [i, [rowName, owner]] of rows.entries()) {
					expect(visible.includes(ids[i] as string), `${actorName} x ${rowName} (SQL)`).toBe(
						canReadUsage(actor, { ownerUserId: owner }),
					);
				}
			}
		} finally {
			await getDb().delete(sessions).where(inArray(sessions.sessionId, ids));
			void eq;
		}
	});
});
