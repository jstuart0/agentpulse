import { afterEach, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../ai/__test_db.js";
import {
	seedChannel,
	seedFinishedTurn,
	seedLiveManagedSession,
	seedProposalWithHitl,
	seedProvider,
} from "../../test-utils/watcher-fixtures.js";

const { getDb, initializeDatabase } = await import("../../db/client.js");
const { aiHitlRequests, aiWatcherReports, notificationChannels } = await import(
	"../../db/schema/index.js"
);
const { stampHitlTelegramSent } = await import("../ai/hitl-service.js");
const { channelSendsSince, channelGlobalCapReached, NOTIFY_DISCORD_GLOBAL_PER_HOUR } = await import(
	"./telegram-budget.js"
);

beforeAll(() => initializeDatabase());
afterEach(async () => {
	await getDb().delete(aiHitlRequests);
	await getDb().delete(aiWatcherReports);
	await getDb().delete(notificationChannels);
});

async function sentHitl(kind: "telegram" | "discord") {
	const channelId = await seedChannel({ userId: "local" });
	await getDb()
		.update(notificationChannels)
		.set({ kind })
		.where(eq(notificationChannels.id, channelId));
	const sessionId = `budget-${crypto.randomUUID()}`;
	await seedLiveManagedSession(sessionId, {});
	const turn = await seedFinishedTurn(sessionId);
	const { hitlId } = await seedProposalWithHitl({
		sessionId,
		providerId: await seedProvider(),
		prompt: "run the tests",
		turnKey: turn.turnKey,
		triggerEventId: turn.stopId,
		channelId,
	});
	await stampHitlTelegramSent(hitlId, kind);
	return { sessionId, channelId };
}

async function sentReport(sessionId: string, status: "sent" | "discord_sent") {
	await getDb()
		.insert(aiWatcherReports)
		.values({
			sessionId,
			turnKey: `p:${crypto.randomUUID()}`,
			status: "delivered",
			verdict: "finished",
			telegramStatus: status,
			telegramSentAt: new Date().toISOString(),
		});
}

test("Telegram and Discord sends are counted apart, reports and HITL requests alike", async () => {
	const since = new Date(Date.now() - 60_000).toISOString();
	await sentHitl("telegram");
	await sentHitl("telegram");
	const { sessionId: discordSession } = await sentHitl("discord");
	await sentReport(discordSession, "discord_sent");
	await sentReport(discordSession, "discord_sent");
	await sentReport(discordSession, "sent");
	expect(await channelSendsSince("telegram", since)).toBe(3);
	expect(await channelSendsSince("discord", since)).toBe(3);
	expect(NOTIFY_DISCORD_GLOBAL_PER_HOUR).toBe(30);
	expect(await channelGlobalCapReached("discord")).toBe(false);
});

test("a Discord send stays Discord's after its channel is deleted", async () => {
	const since = new Date(Date.now() - 60_000).toISOString();
	const { channelId } = await sentHitl("discord");
	await sentHitl("telegram");
	await getDb().delete(notificationChannels).where(eq(notificationChannels.id, channelId));
	expect(await channelSendsSince("discord", since)).toBe(1);
	expect(await channelSendsSince("telegram", since)).toBe(1);
});
