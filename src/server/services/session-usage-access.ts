/**
 * Who may read a session's usage (parent Decision 10): one rule in two forms. `canReadUsage` delegates to
 * `canReadSession`; `usageReadCondition` is the same order as a WHERE clause over `sessions.owner_user_id`.
 * session-usage-access.test.ts holds them equal over a matrix and executes the SQL form.
 */
import { eq, isNull, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Actor } from "../auth/actor.js";
import { sessions } from "../db/schema/index.js";
import { canReadSession } from "./authorization.js";

export function canReadUsage(actor: Actor, row: { ownerUserId: string | null }): boolean {
	return canReadSession(actor, row);
}

/** "none": nothing; "all": no filter; else a condition on `sessions.owner_user_id`. */
export function usageReadCondition(actor: Actor): SQL | "none" | "all" {
	if (actor.role === "none") return "none";
	if (actor.mode === "solo") return "all";
	if (actor.role === "admin") return "all";
	if (actor.userId === null) return "none";
	return or(eq(sessions.ownerUserId, actor.userId), isNull(sessions.ownerUserId)) as SQL;
}

/** The visibility class the aggregate cache is keyed by: `all`, `member:<userId>` or `none`. */
export function usageVisibilityClass(actor: Actor): string {
	const c = usageReadCondition(actor);
	if (c === "none") return "none";
	if (c === "all") return "all";
	return `member:${actor.userId}`;
}
