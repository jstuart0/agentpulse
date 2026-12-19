/**
 * A Notify report copied to Discord is judged and recorded on Discord's own
 * counts: a Telegram message sent a moment ago must not skip it, and it must not
 * skip a Telegram one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../__test_db.js";
import { type LlmStubServer, startLlmStubServer } from "../../../test-utils/llm-stub-server.js";
import { seedVerifiedChannel, withTelegramApi } from "../../../test-utils/telegram-fixtures.js";
import { enableAiRuntime, seedEvent, seedSession } from "../../../test-utils/watcher-fixtures.js";

const { getDb, initializeDatabase } = await import("../../../db/client.js");
const { aiDailySpend, aiWatcherReports, events, notificationChannels, sessions, settings } =
	await import("../../../db/schema/index.js");
const { runNotify } = await import("./watcher-notify.js");
const { createDiscordChannel, markDiscordChannelsVerified } = await import(
	"../../channels/channels-service.js"
);
const { invalidateDiscordDirectory } = await import("../../channels/discord-directory.js");

let stub: LlmStubServer;
const KEY = "sk-test-notify-key-0123456789";
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${"t".repeat(48)}`;
const IDS = {
	application_id: "223456789012345678",
	guild_id: "323456789012345678",
	channel_id: "423456789012345678",
};

beforeAll(async () => {
	await initializeDatabase();
	stub = startLlmStubServer();
});
afterAll(async () => {
	await stub.stop();
});

async function reset() {
	stub?.reset();
	await getDb().delete(aiWatcherReports);
	await getDb().delete(notificationChannels);
	await getDb().delete(events);
	await getDb().delete(sessions);
	await getDb().delete(aiDailySpend);
	await getDb().delete(settings);
	invalidateDiscordDirectory();
}
beforeEach(async () => {
	await reset();
	await enableAiRuntime();
});
afterEach(async () => {
	stub.verify();
	await reset();
});

/** Discord's webhook answers, passing every other request (the model stub) through. */
async function withDiscord<T>(run: (posts: string[]) => Promise<T>): Promise<T> {
	const real = globalThis.fetch;
	const posts: string[] = [];
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const target = String(url);
		if (!target.startsWith(WEBHOOK)) return real(url, init);
		if ((init?.method ?? "GET") === "GET") return Response.json(IDS);
		posts.push(String(init?.body));
		return Response.json({ id: "message" });
	}) as typeof fetch;
	try {
		return await run(posts);
	} finally {
		globalThis.fetch = real;
	}
}

async function verifiedDiscordChannel() {
	const result = await createDiscordChannel({
		webhookUrl: WEBHOOK,
		publicKey: "a".repeat(64),
		reviewerIds: ["523456789012345678"],
	});
	if (!result.ok) throw new Error(result.error);
	await markDiscordChannelsVerified([result.channel.id]);
	return result.channel.id;
}

async function turn(sessionId: string) {
	await seedEvent(sessionId, { eventType: "UserPromptSubmit", category: "prompt", content: "go" });
	const messageId = await seedEvent(sessionId, {
		eventType: "AssistantMessage",
		category: "assistant_message",
		content: "done",
	});
	const stopId = await seedEvent(sessionId, { eventType: "Stop", category: "system_event" });
	return { messageId, stopId };
}

function run(sessionId: string, channelId: string, triggerId: number) {
	return runNotify(
		{
			sessionId,
			agentType: "claude_code",
			displayName: "demo",
			cwd: "/work/project",
			gitBranch: "main",
			currentTask: null,
		},
		{ channelId, maxDailyCents: null },
		{ id: "run-1" },
		{ id: triggerId },
		{
			id: "prov-notify",
			kind: "openai_compatible" as const,
			model: "stub-model",
			baseUrl: stub.baseUrl("openai"),
		},
		KEY,
	);
}

const finished = (messageId: number) =>
	JSON.stringify({ verdict: "finished", why: "All done.", evidence: [`E${messageId}`] });

test("a routine Discord copy is recorded as Discord's and is not skipped by a Telegram one sent just before", async () => {
	const sessionId = `nd-${crypto.randomUUID().slice(0, 8)}`;
	await seedSession(sessionId, { agentType: "claude_code" });
	const telegramChannel = await seedVerifiedChannel({ chatId: "7101" });
	const discordChannel = await withDiscord(() => verifiedDiscordChannel());

	const first = await turn(sessionId);
	stub.script("openai", { text: finished(first.messageId) });
	await withTelegramApi(async () => {
		await run(sessionId, telegramChannel, first.stopId);
	});
	await getDb()
		.update(aiWatcherReports)
		.set({ createdAt: new Date(Date.now() - 5 * 60_000).toISOString() })
		.where(eq(aiWatcherReports.sessionId, sessionId));

	// Seconds later, a new turn goes to Discord: Telegram's ten-minute routine window doesn't apply.
	const second = await turn(sessionId);
	stub.script("openai", { text: finished(second.messageId) });
	await withDiscord(async (posts) => {
		await run(sessionId, discordChannel, second.stopId);
		expect(posts).toHaveLength(1);
		expect(JSON.parse(posts[0]).allowed_mentions).toEqual({ parse: [] });
	});
	const rows = await getDb()
		.select()
		.from(aiWatcherReports)
		.where(eq(aiWatcherReports.sessionId, sessionId));
	expect(rows.map((row) => row.telegramStatus).sort()).toEqual(["discord_sent", "sent"]);

	// A third turn to Discord inside Discord's own ten-minute window is skipped, as Telegram's would be.
	await getDb()
		.update(aiWatcherReports)
		.set({ createdAt: new Date(Date.now() - 5 * 60_000).toISOString() })
		.where(eq(aiWatcherReports.sessionId, sessionId));
	const third = await turn(sessionId);
	stub.script("openai", { text: finished(third.messageId) });
	await withDiscord(async (posts) => {
		await run(sessionId, discordChannel, third.stopId);
		expect(posts).toHaveLength(0);
	});
	const all = await getDb()
		.select()
		.from(aiWatcherReports)
		.where(eq(aiWatcherReports.sessionId, sessionId));
	expect(all.map((row) => row.telegramStatus).sort()).toEqual([
		"discord_sent",
		"discord_skipped_rate_limit",
		"sent",
	]);
});
