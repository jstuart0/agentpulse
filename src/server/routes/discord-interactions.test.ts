import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../services/ai/__test_db.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	cookieHeadersFor,
	jsonRequest,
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
const { createDiscordChannel, getDiscordChannelCredential, getChannelCredential } = await import(
	"../services/channels/channels-service.js"
);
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
}
beforeEach(async () => {
	await reset();
	await enableAiRuntime();
	providerId = await seedProvider();
});
afterEach(reset);

const endpoint = "/api/v1/channels/discord/interactions";
const webhookUrl = `https://discord.com/api/webhooks/123456789012345678/${"t".repeat(48)}`;

async function application() {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
	async function sign(payload: object, offset = 0) {
		const body = JSON.stringify({ id: crypto.randomUUID(), ...payload });
		const timestamp = String(Math.floor(Date.now() / 1000) + offset);
		const bytes = Buffer.from(timestamp + body);
		const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, bytes);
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
	async function tap(customId: string) {
		const request = await sign({
			type: 3,
			data: { custom_id: customId },
			message: { embeds: [{ title: "Review" }] },
		});
		const response = await app.request(endpoint, request);
		expect(response.status).toBe(200);
		return response.json();
	}
	async function enroll(userId?: string) {
		const channel = await createDiscordChannel({ webhookUrl, publicKey, userId, detail: "full" });
		if (!channel) throw new Error("Discord enrollment failed");
		return channel;
	}
	return { publicKey, sign, tap, enroll };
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

test("disabled, unsigned, stale, forged and oversized interactions", async () => {
	const disabled = await app.request(endpoint, { method: "POST" });
	expect(disabled.status).toBe(404);
	expect(await disabled.json()).toEqual({ error: "discord_disabled" });
	const discord = await application();
	await discord.enroll();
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
	const large = await app.request(endpoint, { ...signed, body: "x".repeat(1_048_577) });
	expect(large.status).toBe(413);
	expect(await large.json()).toEqual({ error: "payload_too_large" });
});

test("PING, replay across mounts, and inert test buttons", async () => {
	const discord = await application();
	await discord.enroll();
	const ping = await discord.sign({ type: 1 });
	const pong = await app.request(endpoint, ping);
	expect(pong.status).toBe(200);
	expect(await pong.json()).toEqual({ type: 1 });
	const repeat = await app.request(endpoint.replace("/api/", "/app-api/"), ping);
	expect(repeat.status).toBe(401);
	expect(await repeat.json()).toEqual({ error: "replayed_request" });
	expect(await discord.tap("test:noop:approve")).toMatchObject({ type: 4, data: { flags: 64 } });
});

for (const action of ["approve", "decline"]) {
	test(`${action} resolves only proposals tied to the signing application`, async () => {
		const discord = await application();
		const other = await application();
		await other.enroll();
		await discord.enroll();
		const channel = await discord.enroll();
		const { sessionId, hitlId, status } = await proposal(channel.id);
		const customId = `hitl:${hitlId}:${action}`;
		expect(await other.tap(customId)).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(await status()).toBe("awaiting_reply");
		expect(await discord.tap(customId)).toMatchObject({
			type: 7,
			data: { embeds: [{ title: "Review" }], components: [] },
		});
		const actions = await getDb()
			.select()
			.from(controlActions)
			.where(eq(controlActions.sessionId, sessionId));
		if (action === "decline") {
			expect(await status()).toBe("declined");
			expect(actions).toHaveLength(0);
			return;
		}
		expect(await status()).toBe("applied");
		expect(actions).toHaveLength(1);
		expect(actions[0].requestedBy).toBe("discord");
		const [audit] = await getDb()
			.select()
			.from(aiDispatchAudit)
			.where(eq(aiDispatchAudit.sessionId, sessionId));
		expect(audit).toMatchObject({
			actorKind: "discord",
			outcome: "sent",
			controlActionId: actions[0].id,
		});
	});
}

test("team approvals require an owner with authority over the session", async () => {
	await setStoredMode("team");
	const owner = await seedLocalUser("owner");
	const other = await seedLocalUser("other");
	const discord = await application();
	for (const userId of ["local", other.id]) {
		const channel = await discord.enroll(userId);
		const { hitlId, status } = await proposal(channel.id, owner.id);
		expect(await discord.tap(`hitl:${hitlId}:approve`)).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(await status()).toBe("awaiting_reply");
	}
});

test("enrollment keeps secrets encrypted and test delivery uses distinct inert buttons", async () => {
	await setStoredMode("team");
	const admin = await seedLocalUser("admin", "admin");
	const headers = await cookieHeadersFor(admin.id);
	const { publicKey } = await application();
	const botToken = "private-test-token";
	const credentials = { publicKey, webhookUrl, botToken };
	const res = await app.request(
		"/api/v1/channels",
		jsonRequest("POST", { kind: "discord", ...credentials }, headers),
	);
	expect(res.status).toBe(201);
	const created = await res.text();
	const listed = await app.request("/api/v1/channels", { headers });
	expect(listed.status).toBe(200);
	const list = await listed.text();
	const [row] = await getDb().select().from(notificationChannels);
	expect(row.verifiedAt).toBeTruthy();
	expect(list).toContain(row.id);
	for (const secret of Object.values(credentials)) {
		expect(created).not.toContain(secret);
		expect(list).not.toContain(secret);
		expect(row.credentialCiphertext).not.toContain(secret);
	}
	expect(await getDiscordChannelCredential(row.id)).toEqual(credentials);
	expect(await getChannelCredential(row.id)).toBeNull();
	const url = `/api/v1/channels/${row.id}`;
	const patch = await app.request(`${url}/config`, jsonRequest("PATCH", { detail: "full" }, headers));
	expect(patch.status).toBe(200);
	const relink = await app.request(`${url}/relink`, jsonRequest("POST", {}, headers));
	expect(relink.status).toBe(400);
	const original = globalThis.fetch;
	const calls: { url: string; init?: RequestInit }[] = [];
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		return Response.json({ id: "message" });
	}) as typeof fetch;
	try {
		const testResult = await app.request(`${url}/test`, jsonRequest("POST", {}, headers));
		expect(await testResult.json()).toEqual({ ok: true, externalMessageId: "message" });
		expect(calls[0].url).toBe(`${webhookUrl}?wait=true&with_components=true`);
		expect(calls[0].init).toMatchObject({ method: "POST", redirect: "manual" });
		const payload = JSON.parse(String(calls[0].init?.body));
		expect(payload.components[0].components).toMatchObject([
			{ custom_id: "test:noop:approve" },
			{ custom_id: "test:noop:decline" },
		]);
		const channel = JSON.parse(created).channel;
		const sessionId = "example";
		await discordAdapter.send(channel, {
			sessionId,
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
			sessionId,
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
	} finally {
		globalThis.fetch = original;
	}
});
