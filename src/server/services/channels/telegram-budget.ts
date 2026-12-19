/**
 * The global caps on chat messages per hour, one per channel kind: reports and
 * HITL requests together, across every session, counted from what was actually
 * sent (the `telegram_sent_at` stamps), so a restart can't reset a cap and a
 * spike of escalations can't drown the chat. Telegram and Discord are counted
 * apart: a busy Discord channel must not use up the Telegram budget, or the
 * other way round. (The stamp columns carry Telegram's name because it came
 * first; the kind is stored with each stamp: a report's in its status, a HITL's as a suffix on the time.)
 */
import { and, eq, gte, isNull, like, ne, notLike, or, sql } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { aiHitlRequests, aiWatcherReports } from "../../db/schema/index.js";
import { HITL_DISCORD_STAMP_SUFFIX } from "../ai/hitl-service.js";

export const NOTIFY_TELEGRAM_GLOBAL_PER_HOUR = 30;
/** Discord webhooks allow far more; this keeps a channel readable, and matches Telegram's. */
export const NOTIFY_DISCORD_GLOBAL_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;

export type BudgetChannelKind = "telegram" | "discord";

export function globalPerHour(kind: BudgetChannelKind): number {
	return kind === "discord" ? NOTIFY_DISCORD_GLOBAL_PER_HOUR : NOTIFY_TELEGRAM_GLOBAL_PER_HOUR;
}

/** How many messages (reports and HITL requests) were sent on this kind of channel since `sinceIso`. */
export async function channelSendsSince(
	kind: BudgetChannelKind,
	sinceIso: string,
): Promise<number> {
	const db = getDb();
	const [reports] = await db
		.select({ n: sql<number>`count(*)` })
		.from(aiWatcherReports)
		.where(
			and(
				gte(aiWatcherReports.telegramSentAt, sinceIso),
				kind === "discord"
					? eq(aiWatcherReports.telegramStatus, "discord_sent")
					: or(
							isNull(aiWatcherReports.telegramStatus),
							ne(aiWatcherReports.telegramStatus, "discord_sent"),
						),
			),
		);
	const [hitlRow] = await db
		.select({ n: sql<number>`count(*)` })
		.from(aiHitlRequests)
		.where(
			and(
				gte(aiHitlRequests.telegramSentAt, sinceIso),
				kind === "discord"
					? like(aiHitlRequests.telegramSentAt, `%${HITL_DISCORD_STAMP_SUFFIX}`)
					: notLike(aiHitlRequests.telegramSentAt, `%${HITL_DISCORD_STAMP_SUFFIX}`),
			),
		);
	const hitls = Number(hitlRow?.n ?? 0);
	return Number(reports?.n ?? 0) + hitls;
}

/** How many Telegram messages (reports and HITL requests) were sent since `sinceIso`. */
export function telegramSendsSince(sinceIso: string): Promise<number> {
	return channelSendsSince("telegram", sinceIso);
}

/** True when the last hour already holds this kind's cap. */
export async function channelGlobalCapReached(
	kind: BudgetChannelKind,
	now = Date.now(),
): Promise<boolean> {
	const since = new Date(now - HOUR_MS).toISOString();
	return (await channelSendsSince(kind, since)) >= globalPerHour(kind);
}

export function telegramGlobalCapReached(now = Date.now()): Promise<boolean> {
	return channelGlobalCapReached("telegram", now);
}
