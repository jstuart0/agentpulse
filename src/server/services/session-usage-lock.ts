/**
 * The one per-session fence between a usage write's ownership recheck and the transitions that change who
 * owns a session (a takeover's bind and its release): on Postgres they all take this transaction-scoped advisory
 * lock first, so a recheck either sees the committed transition or finishes before it starts (AGEN-164,
 * review A2). SQLite has one writer connection, so there is nothing to take. A leaf: it imports only the config.
 */
import { sql } from "drizzle-orm";
import { config } from "../config.js";

export async function lockSessionUsage(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	tx: any,
	sessionId: string,
): Promise<void> {
	if (config.dialect !== "postgres") return;
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtextextended(${`session_usage:${sessionId}`}, 0))`,
	);
}
