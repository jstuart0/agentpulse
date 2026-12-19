import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import "../services/ai/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	cookieHeadersFor,
	jsonRequest,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";
import {
	clearSetting,
	enableAiRuntime,
	seedFinishedTurn,
	seedLiveManagedSession,
	seedProposalWithHitl,
	seedProvider,
	sha256,
} from "../test-utils/watcher-fixtures.js";

const { getDb, initializeDatabase } = await import("../db/client.js");
const schema = await import("../db/schema/index.js");
const {
	aiDispatchAudit,
	aiHitlRequests,
	controlActions,
	events,
	launchRequests,
	managedSessions,
	notificationChannels,
	sessions,
	supervisors,
	watcherProposals,
} = schema;
const { app } = await import("../app.js");
const {
	MAX_DISCORD_CHANNELS_PER_USER,
	createDiscordChannel,
	getDiscordChannelCredential,
	markDiscordChannelsVerified,
	getChannelCredential,
} = await import("../services/channels/channels-service.js");
const { discordChannelsForApplication, invalidateDiscordDirectory } = await import(
	"../services/channels/discord-directory.js"
);
const { setLabsFlag } = await import("../services/labs-service.js");
const { discordAdapter } = await import("../services/channels/discord.js");
const feature = await import("../services/ai/feature.js");

const PROMPT = "Run the failing test and fix it";
let providerId = "";
beforeAll(() => initializeDatabase());

async function reset() {
	await getDb().delete(aiHitlRequests);
	await getDb().delete(watcherProposals);
	await getDb().delete(controlActions);
	await getDb().delete(managedSessions);
	await getDb().delete(launchRequests);
	await getDb().delete(events);
	await getDb().delete(sessions);
	await getDb().delete(supervisors);
	await getDb().delete(notificationChannels);
	await resetIdentityState();
	await clearSetting(feature.AI_KILL_SWITCH_KEY);
	invalidateDiscordDirectory();
}

// What Discord says about each webhook (GET) and the messages it accepts (POST).
const webhooks = new Map<string, Record<string, string>>();
const realFetch = globalThis.fetch;
beforeEach(async () => {
	await reset();
	await enableAiRuntime();
	await setLabsFlag("discordChannel", true);
	providerId = await seedProvider();
	webhooks.clear();
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const target = String(url);
		const info = webhooks.get(target);
		if ((init?.method ?? "GET") === "GET") {
			return info ? Response.json(info) : new Response("{}", { status: 404 });
		}
		return Response.json({ id: "message" });
	}) as typeof fetch;
});
afterEach(async () => {
	globalThis.fetch = realFetch;
	await reset();
});

const endpoint = "/api/v1/channels/discord/interactions";
const REVIEWER = "223456789012345678";
const STRANGER = "323456789012345678";
const GUILD = "423456789012345678";
const CHANNEL = "523456789012345678";

function snowflake() {
	return String(Math.floor(Math.random() * 8e17) + 1e17);
}

async function application() {
	const appId = snowflake();
	const webhookUrl = `https://discord.com/api/webhooks/${snowflake()}/${"t".repeat(48)}`;
	webhooks.set(webhookUrl, { application_id: appId, guild_id: GUILD, channel_id: CHANNEL });
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString(
		"hex",
	);
	async function sign(payload: object, offset = 0) {
		const body = JSON.stringify({ id: snowflake(), application_id: appId, ...payload });
		const timestamp = String(Math.floor(Date.now() / 1000) + offset);
		const signature = await crypto.subtle.sign(
			"Ed25519",
			pair.privateKey,
			Buffer.from(timestamp + body),
		);
		return {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Signature-Timestamp": timestamp,
				"X-Signature-Ed25519": Buffer.from(signature).toString("hex"),
			},
			body,
		};
	}
	async function ping() {
		const response = await app.request(endpoint, await sign({ type: 1 }));
		expect(response.status).toBe(200);
	}
	async function tap(
		customId: string,
		who: Record<string, unknown> = {
			guild_id: GUILD,
			channel_id: CHANNEL,
			member: { user: { id: REVIEWER } },
		},
	) {
		const request = await sign({
			type: 3,
			data: { custom_id: customId },
			message: { embeds: [{ title: "Review" }] },
			...who,
		});
		const response = await app.request(endpoint, request);
		// A click naming a guild and channel no enrolled channel is pinned to finds no key to try,
		// and gets the endpoint's one answer for anything it can't verify.
		if (response.status === 401) return { unverifiable: true };
		expect(response.status).toBe(200);
		return response.json();
	}
	async function enroll(
		options: { userId?: string; reviewerIds?: string[]; verify?: boolean } = {},
	) {
		const result = await createDiscordChannel({
			webhookUrl,
			publicKey,
			userId: options.userId,
			reviewerIds: options.reviewerIds ?? [REVIEWER],
			detail: "full",
		});
		if (!result.ok) throw new Error(`Discord enrollment failed: ${result.error}`);
		if (options.verify !== false) await ping();
		return result.channel;
	}
	return { appId, publicKey, webhookUrl, sign, ping, tap, enroll };
}

async function proposal(channelId: string, ownerUserId?: string) {
	const sessionId = `discord-${crypto.randomUUID()}`;
	await seedLiveManagedSession(sessionId, { ownerUserId });
	const turn = await seedFinishedTurn(sessionId);
	const { hitlId } = await seedProposalWithHitl({
		sessionId,
		providerId,
		prompt: PROMPT,
		turnKey: turn.turnKey,
		triggerEventId: turn.stopId,
		channelId,
	});
	async function status() {
		const [row] = await getDb().select().from(aiHitlRequests).where(eq(aiHitlRequests.id, hitlId));
		return row.status;
	}
	return { sessionId, hitlId, status };
}

const refused = { type: 4, data: { content: "Not authorized.", flags: 64 } };

test("unsigned, stale, forged, unknown, disabled and oversized requests are all the same 401", async () => {
	const unknown = await (await application()).sign({ type: 1 });
	const nobody = await app.request(endpoint, unknown);
	expect(nobody.status).toBe(401);
	const unknownBody = await nobody.json();
	expect(unknownBody).toEqual({ error: "invalid_signature" });
	const discord = await application();
	await discord.enroll({ verify: false });
	const stale = await discord.sign({ type: 1 }, -301);
	for (const headers of [new Headers(), new Headers(stale.headers)]) {
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const request = { method: "POST", headers, body, duplex: "half" as const };
		expect((await app.request(endpoint, request)).status).toBe(401);
		expect(pulls).toBe(0);
	}
	const signed = await discord.sign({ type: 1 });
	const forged = await app.request(endpoint, { ...signed, body: `${signed.body} ` });
	expect(forged.status).toBe(401);
	// Labs flag off: indistinguishable from an unknown application.
	await setLabsFlag("discordChannel", false);
	const off = await app.request(endpoint, signed);
	expect(off.status).toBe(401);
	expect(await off.json()).toEqual(unknownBody);
	await setLabsFlag("discordChannel", true);
	const large = await app.request(endpoint, { ...signed, body: "x".repeat(1_048_577) });
	expect(large.status).toBe(413);
	expect(await large.json()).toEqual({ error: "payload_too_large" });
});

test("a channel is unverified until a signed PING; PING replay is refused; test buttons are inert", async () => {
	const discord = await application();
	const channel = await discord.enroll({ verify: false });
	expect(channel.verifiedAt).toBeNull();
	// A different key's PING for the same application does not verify it.
	const impostor = await application();
	const forgedPing = await impostor.sign({ type: 1, application_id: discord.appId });
	expect((await app.request(endpoint, forgedPing)).status).toBe(401);
	const [before] = await getDb().select().from(notificationChannels);
	expect(before.verifiedAt).toBeNull();
	const ping = await discord.sign({ type: 1 });
	const pong = await app.request(endpoint, ping);
	expect(pong.status).toBe(200);
	expect(await pong.json()).toEqual({ type: 1 });
	const [after] = await getDb().select().from(notificationChannels);
	expect(after.verifiedAt).toBeTruthy();
	const repeat = await app.request(endpoint.replace("/api/", "/app-api/"), ping);
	expect(repeat.status).toBe(401);
	expect(await repeat.json()).toEqual({ error: "replayed_request" });
	expect(await discord.tap("test:noop:approve")).toMatchObject({ type: 4, data: { flags: 64 } });
});

test("decisions on an unverified channel are refused for both actions", async () => {
	const discord = await application();
	const channel = await discord.enroll({ verify: false });
	for (const action of ["approve", "decline"]) {
		const { hitlId, status } = await proposal(channel.id);
		expect(await discord.tap(`hitl:${hitlId}:${action}`)).toMatchObject(refused);
		expect(await status()).toBe("awaiting_reply");
	}
});

for (const action of ["approve", "decline"]) {
	test(`${action} resolves only for a listed reviewer, in the pinned guild and channel, through the signing application`, async () => {
		const discord = await application();
		const other = await application();
		await other.enroll();
		const channel = await discord.enroll();
		const { sessionId, hitlId, status } = await proposal(channel.id);
		const customId = `hitl:${hitlId}:${action}`;
		const inside = { guild_id: GUILD, channel_id: CHANNEL };
		// A different application, a user not on the list (as member and as DM user), another
		// guild, another channel, and no identity at all: every one is refused and changes nothing.
		expect(await other.tap(customId)).toMatchObject({ type: 4, data: { flags: 64 } });
		for (const who of [
			{ ...inside, member: { user: { id: STRANGER } } },
			{ ...inside, user: { id: STRANGER } },
			{ ...inside, member: { user: { id: STRANGER } }, user: { id: REVIEWER } },
			{ guild_id: snowflake(), channel_id: CHANNEL, member: { user: { id: REVIEWER } } },
			{ guild_id: GUILD, channel_id: snowflake(), member: { user: { id: REVIEWER } } },
			{ channel_id: CHANNEL, member: { user: { id: REVIEWER } } },
			{ ...inside },
			{ ...inside, member: { user: { id: REVIEWER } }, id: "not-a-snowflake" },
		]) {
			const answer = await discord.tap(customId, who);
			if (!("unverifiable" in answer)) expect(answer).toMatchObject(refused);
			expect(await status()).toBe("awaiting_reply");
		}
		const interactionId = snowflake();
		const request = await discord.sign({
			id: interactionId,
			type: 3,
			data: { custom_id: customId },
			message: { embeds: [{ title: "Review" }] },
			...inside,
			// The DM-style `user` is the fallback only when there is no member.
			user: { id: REVIEWER },
		});
		const response = await app.request(endpoint, request);
		expect(await response.json()).toMatchObject({
			type: 7,
			data: { embeds: [{ title: "Review" }], components: [] },
		});
		const actions = await getDb()
			.select()
			.from(controlActions)
			.where(eq(controlActions.sessionId, sessionId));
		const identity = {
			userId: REVIEWER,
			guildId: GUILD,
			channelId: CHANNEL,
			interactionId,
			channelRowId: channel.id,
		};
		const [response_] = await getDb()
			.select()
			.from(events)
			.where(eq(events.eventType, "AiHitlResponse"));
		expect(JSON.parse(JSON.stringify(response_.rawPayload)).discord).toEqual({
			user_id: REVIEWER,
			guild_id: GUILD,
			channel_id: CHANNEL,
			interaction_id: interactionId,
			channel_row_id: channel.id,
		});
		if (action === "decline") {
			expect(await status()).toBe("declined");
			expect(actions).toHaveLength(0);
			return;
		}
		expect(await status()).toBe("applied");
		expect(actions).toHaveLength(1);
		expect(actions[0].requestedBy).toBe("discord");
		// The send's own event names the same Discord identity as the decision's.
		const [sent] = await getDb()
			.select()
			.from(events)
			.where(and(eq(events.eventType, "AiContinueSent"), eq(events.sessionId, sessionId)));
		expect(JSON.parse(JSON.stringify(sent.rawPayload)).discord).toEqual({
			user_id: REVIEWER,
			guild_id: GUILD,
			channel_id: CHANNEL,
			interaction_id: interactionId,
			channel_row_id: channel.id,
		});
		const [audit] = await getDb()
			.select()
			.from(aiDispatchAudit)
			.where(eq(aiDispatchAudit.sessionId, sessionId));
		expect(audit).toMatchObject({
			actorKind: "discord",
			outcome: "sent",
			controlActionId: actions[0].id,
		});
		expect(audit.configSnapshot?.discord).toEqual(identity);
	});
}

test("team approvals require an owner with authority over the session", async () => {
	await setStoredMode("team");
	const owner = await seedLocalUser("owner");
	const other = await seedLocalUser("other");
	const discord = await application();
	for (const userId of ["local", other.id]) {
		const channel = await discord.enroll({ userId });
		const { hitlId, status } = await proposal(channel.id, owner.id);
		expect(await discord.tap(`hitl:${hitlId}:approve`)).toMatchObject({
			type: 4,
			data: { flags: 64 },
		});
		expect(await status()).toBe("awaiting_reply");
	}
});

test("enrollment is a person's act, keeps secrets encrypted, starts unverified and is capped", async () => {
	await setStoredMode("team");
	const admin = await seedLocalUser("admin", "admin");
	const headers = await cookieHeadersFor(admin.id);
	const discord = await application();
	const credentials = {
		publicKey: discord.publicKey,
		webhookUrl: discord.webhookUrl,
		reviewerIds: [REVIEWER],
	};
	// An API key, even a manage key owned by an admin, can't enroll a channel.
	const key = await seedKey("manage", ["manage"], admin.id);
	const byKey = await app.request(
		"/api/v1/channels",
		jsonRequest("POST", { kind: "discord", ...credentials }, bearerHeaders(key.key)),
	);
	expect(byKey.status).toBe(403);
	expect(await byKey.json()).toEqual({ error: "human_required" });
	expect(await getDb().select().from(notificationChannels)).toHaveLength(0);
	// A bot token isn't used for anything, so it isn't accepted. Nor is a bad reviewer list.
	for (const extra of [
		{ botToken: "private-test-token" },
		{ reviewerIds: [] },
		{ reviewerIds: ["not-a-snowflake"] },
		{ reviewerIds: Array.from({ length: 11 }, snowflake) },
	]) {
		const bad = await app.request(
			"/api/v1/channels",
			jsonRequest("POST", { kind: "discord", ...credentials, ...extra }, headers),
		);
		expect(bad.status).toBe(400);
	}
	// A webhook Discord doesn't know (or that no application owns) is refused.
	webhooks.delete(discord.webhookUrl);
	const unknownWebhook = await app.request(
		"/api/v1/channels",
		jsonRequest("POST", { kind: "discord", ...credentials }, headers),
	);
	expect(unknownWebhook.status).toBe(502);
	webhooks.set(discord.webhookUrl, { guild_id: GUILD, channel_id: CHANNEL });
	expect(
		(
			await app.request(
				"/api/v1/channels",
				jsonRequest("POST", { kind: "discord", ...credentials }, headers),
			)
		).status,
	).toBe(502);
	webhooks.set(discord.webhookUrl, {
		application_id: discord.appId,
		guild_id: GUILD,
		channel_id: CHANNEL,
	});
	const res = await app.request(
		"/api/v1/channels",
		jsonRequest("POST", { kind: "discord", ...credentials }, headers),
	);
	expect(res.status).toBe(201);
	const created = await res.text();
	const listed = await app.request("/api/v1/channels", { headers });
	const list = await listed.text();
	const [row] = await getDb().select().from(notificationChannels);
	expect(row.verifiedAt).toBeNull();
	expect(list).toContain(row.id);
	for (const secret of [credentials.publicKey, credentials.webhookUrl, REVIEWER]) {
		expect(created).not.toContain(secret);
		expect(list).not.toContain(secret);
		expect(row.credentialCiphertext).not.toContain(secret);
	}
	// Nothing is sent until Discord has pinged the endpoint with this key.
	expect(await getDiscordChannelCredential(row.id)).toBeNull();
	const url = `/api/v1/channels/${row.id}`;
	expect((await app.request(`${url}/test`, jsonRequest("POST", {}, headers))).status).toBe(400);
	await discord.ping();
	expect(await getDiscordChannelCredential(row.id)).toEqual({
		webhookUrl: discord.webhookUrl,
		publicKey: discord.publicKey,
		applicationId: discord.appId,
		guildId: GUILD,
		channelId: CHANNEL,
		reviewerIds: [REVIEWER],
	});
	expect(await getChannelCredential(row.id)).toBeNull();
	const patch = await app.request(
		`${url}/config`,
		jsonRequest("PATCH", { detail: "full" }, headers),
	);
	expect(patch.status).toBe(200);
	// So does the detail level: `full` adds prompts and Approve buttons.
	for (const detail of ["full", "minimal"]) {
		const byKeyDetail = await app.request(
			`${url}/config`,
			jsonRequest("PATCH", { detail }, bearerHeaders(key.key)),
		);
		expect(byKeyDetail.status).toBe(403);
	}
	// Reviewers change only by a person, and take effect at once.
	const byKeyPatch = await app.request(
		`${url}/config`,
		jsonRequest("PATCH", { reviewerIds: [STRANGER] }, bearerHeaders(key.key)),
	);
	expect(byKeyPatch.status).toBe(403);
	const reviewers = await app.request(
		`${url}/config`,
		jsonRequest("PATCH", { reviewerIds: [STRANGER, STRANGER] }, headers),
	);
	expect(reviewers.status).toBe(200);
	expect((await getDiscordChannelCredential(row.id))?.reviewerIds).toEqual([STRANGER]);
	const relink = await app.request(`${url}/relink`, jsonRequest("POST", {}, headers));
	expect(relink.status).toBe(400);
	const calls: { url: string; init?: RequestInit }[] = [];
	const lookup = globalThis.fetch;
	globalThis.fetch = (async (target: string, init?: RequestInit) => {
		if ((init?.method ?? "GET") === "GET") return lookup(target, init);
		calls.push({ url: String(target), init });
		return Response.json({ id: "message" });
	}) as typeof fetch;
	const testResult = await app.request(`${url}/test`, jsonRequest("POST", {}, headers));
	expect(await testResult.json()).toEqual({ ok: true, externalMessageId: "message" });
	expect(calls[0].url).toBe(`${discord.webhookUrl}?wait=true&with_components=true`);
	expect(calls[0].init).toMatchObject({ method: "POST", redirect: "manual" });
	const payload = JSON.parse(String(calls[0].init?.body));
	expect(payload.allowed_mentions).toEqual({ parse: [] });
	expect(payload.components[0].components).toMatchObject([
		{ custom_id: "test:noop:approve" },
		{ custom_id: "test:noop:decline" },
	]);
	const channel = JSON.parse(created).channel;
	await discordAdapter.send(channel, {
		sessionId: "example",
		hitlId: "request",
		proposalId: "proposal",
		sessionDisplayName: "Demo",
		decision: "continue",
		prompt: PROMPT,
		why: null,
		deliverable: true,
		approvable: true,
		promptSha256: sha256(PROMPT),
		detail: "full",
	});
	expect(String(calls[1].init?.body)).toContain("hitl:request:approve");
	await discordAdapter.sendReport?.(channel, {
		sessionId: "example",
		sessionLabel: "Demo",
		verdict: "finished",
		why: "private note",
		detail: "minimal",
		dashboardUrl: "https://example.org/dashboard",
	});
	const report = String(calls[2].init?.body);
	expect(report).toContain("AgentPulse summary");
	expect(report).toContain("https://example.org/dashboard");
	expect(report).not.toContain("private note");
	expect(report).not.toContain("components");
	await discordAdapter.sendReport?.(channel, {
		sessionId: "example",
		sessionLabel: "[open](https://evil.example)",
		verdict: "finished",
		why: "[sign in](https://evil.example/login) @everyone",
		detail: "full",
		dashboardUrl: null,
	});
	const hostileReport = JSON.parse(String(calls[3].init?.body));
	expect(hostileReport.embeds[0].description).toBe(
		"\\[sign in\\]\\(https\\://evil.example/login\\) \\@everyone",
	);
	expect(hostileReport.embeds[0].title).not.toContain("](");
	expect(hostileReport.allowed_mentions).toEqual({ parse: [] });
	// The per-user cap (MAX_DISCORD_CHANNELS_PER_USER, in channels-service.ts).
	for (let n = 1; n < MAX_DISCORD_CHANNELS_PER_USER; n++) {
		const extra = await application();
		const ok = await app.request(
			"/api/v1/channels",
			jsonRequest(
				"POST",
				{
					kind: "discord",
					publicKey: extra.publicKey,
					webhookUrl: extra.webhookUrl,
					reviewerIds: [REVIEWER],
				},
				headers,
			),
		);
		expect(ok.status).toBe(201);
	}
	const over = await application();
	const capped = await app.request(
		"/api/v1/channels",
		jsonRequest(
			"POST",
			{
				kind: "discord",
				publicKey: over.publicKey,
				webhookUrl: over.webhookUrl,
				reviewerIds: [REVIEWER],
			},
			headers,
		),
	);
	expect(capped.status).toBe(409);
	expect((await capped.json()).error).toBe("channel_limit");
	// Another user is counted separately.
	const theirs = await createDiscordChannel({
		userId: "someone-else",
		publicKey: over.publicKey,
		webhookUrl: over.webhookUrl,
		reviewerIds: [REVIEWER],
	});
	expect(theirs.ok).toBe(true);
});

test("with the Discord Labs flag off a person can't enroll a Discord channel, and nothing is stored", async () => {
	await setStoredMode("team");
	const admin = await seedLocalUser("admin", "admin");
	const headers = await cookieHeadersFor(admin.id);
	const discord = await application();
	await setLabsFlag("discordChannel", false);
	const res = await app.request(
		"/api/v1/channels",
		jsonRequest(
			"POST",
			{
				kind: "discord",
				publicKey: discord.publicKey,
				webhookUrl: discord.webhookUrl,
				reviewerIds: [REVIEWER],
			},
			headers,
		),
	);
	expect(res.status).toBe(409);
	expect(await res.json()).toEqual({ error: "discord_disabled" });
	expect(await getDb().select().from(notificationChannels)).toHaveLength(0);
});

test("a decline, like an approve, needs the channel's owner to have authority over the session", async () => {
	await setStoredMode("team");
	const owner = await seedLocalUser("owner");
	const other = await seedLocalUser("other");
	const discord = await application();
	for (const userId of ["local", other.id]) {
		const channel = await discord.enroll({ userId });
		const { hitlId, status } = await proposal(channel.id, owner.id);
		expect(await discord.tap(`hitl:${hitlId}:decline`)).toMatchObject({
			type: 4,
			data: { flags: 64 },
		});
		expect(await status()).toBe("awaiting_reply");
	}
	const ownerChannel = await discord.enroll({ userId: owner.id });
	const { hitlId, status } = await proposal(ownerChannel.id, owner.id);
	expect(await discord.tap(`hitl:${hitlId}:decline`)).toMatchObject({ type: 7 });
	expect(await status()).toBe("declined");
});

test("a decision is judged on the channel as stored, not on a cache another replica made stale", async () => {
	const discord = await application();
	const channel = await discord.enroll();
	const { encryptSecretAsync, decryptSecretAsync } = await import("../services/ai/secrets.js");
	// Another replica changes the row; this process's directory is not told.
	async function writeBehindTheCache(
		change: (c: Record<string, unknown>) => Record<string, unknown>,
	) {
		const [row] = await getDb()
			.select()
			.from(notificationChannels)
			.where(eq(notificationChannels.id, channel.id));
		const credential = JSON.parse(await decryptSecretAsync(row.credentialCiphertext as string));
		await getDb()
			.update(notificationChannels)
			.set({ credentialCiphertext: await encryptSecretAsync(JSON.stringify(change(credential))) })
			.where(eq(notificationChannels.id, channel.id));
	}
	const one = await proposal(channel.id);
	await discordChannelsForApplication(discord.appId); // the cache holds the reviewer
	await writeBehindTheCache((c) => ({ ...c, reviewerIds: [STRANGER] }));
	expect(await discord.tap(`hitl:${one.hitlId}:decline`)).toMatchObject(refused);
	expect(await one.status()).toBe("awaiting_reply");
	// The same for a channel another replica deactivated.
	await writeBehindTheCache((c) => ({ ...c, reviewerIds: [REVIEWER] }));
	expect(await discord.tap(`hitl:${one.hitlId}:decline`)).toMatchObject({ type: 7 });
	const two = await proposal(channel.id);
	await getDb()
		.update(notificationChannels)
		.set({ isActive: false })
		.where(eq(notificationChannels.id, channel.id));
	expect(await discord.tap(`hitl:${two.hitlId}:decline`)).toMatchObject(refused);
	expect(await two.status()).toBe("awaiting_reply");
});

test("junk-key channels under the same application can't crowd the real key out of the tried keys", async () => {
	const discord = await application();
	const decoys = MAX_DISCORD_CHANNELS_PER_USER + 3;
	for (let i = 0; i < decoys; i++) {
		const junk = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
		const junkKey = Buffer.from(
			await crypto.subtle.exportKey("raw", (junk as CryptoKeyPair).publicKey),
		).toString("hex");
		const url = `https://discord.com/api/webhooks/${snowflake()}/${"t".repeat(48)}`;
		webhooks.set(url, { application_id: discord.appId, guild_id: GUILD, channel_id: snowflake() });
		const made = await createDiscordChannel({
			webhookUrl: url,
			publicKey: junkKey,
			userId: `decoy-${i}`,
			reviewerIds: [REVIEWER],
		});
		if (!made.ok) throw new Error(made.error);
		await markDiscordChannelsVerified([made.channel.id]);
	}
	// The real channel comes after the decoys, so only narrowing keeps its key inside the cap.
	const channel = await discord.enroll();
	const { hitlId, status } = await proposal(channel.id);
	expect(await discord.tap(`hitl:${hitlId}:decline`)).toMatchObject({ type: 7 });
	expect(await status()).toBe("declined");
});

test("the endpoint resolves keys from a cached directory, refreshed by every channel write", async () => {
	const discord = await application();
	expect(await discordChannelsForApplication(discord.appId)).toEqual([]);
	const channel = await discord.enroll({ verify: false });
	const first = await discordChannelsForApplication(discord.appId);
	expect(first).toHaveLength(1);
	expect(first[0]).toMatchObject({
		id: channel.id,
		publicKey: discord.publicKey,
		verifiedAt: null,
	});
	// Served from memory until something writes a channel.
	expect(await discordChannelsForApplication(discord.appId)).toBe(first);
	await discord.ping();
	const verified = await discordChannelsForApplication(discord.appId);
	expect(verified).not.toBe(first);
	expect(verified[0].verifiedAt).toBeTruthy();
	expect(JSON.stringify(verified)).not.toContain(discord.webhookUrl);
	const { deleteChannel } = await import("../services/channels/channels-service.js");
	await deleteChannel(channel.id);
	expect(await discordChannelsForApplication(discord.appId)).toEqual([]);
});

test("requests per client address are limited before any parsing", async () => {
	const proxies = process.env.AGENTPULSE_TRUSTED_PROXIES;
	// The test peer is 0.0.0.0; trust it so a forwarded address picks this test's own bucket.
	process.env.AGENTPULSE_TRUSTED_PROXIES = "0.0.0.0/32";
	try {
		let limited = 0;
		for (let n = 0; n < 130; n++) {
			const response = await app.request(endpoint, {
				method: "POST",
				headers: { "X-Forwarded-For": "203.0.113.77" },
			});
			if (response.status === 429) limited++;
			else expect(response.status).toBe(401);
		}
		expect(limited).toBeGreaterThan(0);
	} finally {
		if (proxies === undefined) process.env.AGENTPULSE_TRUSTED_PROXIES = undefined;
		else process.env.AGENTPULSE_TRUSTED_PROXIES = proxies;
	}
});
