import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import "../../db/__test_db.js";
import {
	escapeDiscordMarkdown,
	formatDiscordHitlPayload,
	validateDiscordPublicKey,
	validateDiscordWebhookUrl,
	verifyDiscordSignature,
} from "./discord.js";
import type { SendChannelMessageInput } from "./types.js";

const path = `/api/webhooks/123456789012345678/${"x".repeat(48)}`;

test("only HTTPS Discord webhook destinations are allowed", () => {
	for (const host of ["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]) {
		const url = `https://${host}${path}`;
		expect(validateDiscordWebhookUrl(url)).toBe(url);
		expect(validateDiscordWebhookUrl(url.replace("api/", "api/v10/"))).toBeTruthy();
	}
	for (const url of [
		`http://discord.com${path}`,
		`https://discord.com.example.org${path}`,
		["https://", "user", ":", "pass", "@discord.com", path].join(""),
		`https://discord.com:9000${path}`,
		`https://discord.com${path}/extra`,
		`https://discord.com${path}?wait=false`,
		"https://discord.com/api/webhooks/123/short",
	]) {
		expect(validateDiscordWebhookUrl(url)).toBeNull();
	}
});

async function keys() {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const bytes = await crypto.subtle.exportKey("raw", pair.publicKey);
	return { publicKeyHex: Buffer.from(bytes).toString("hex"), privateKey: pair.privateKey };
}

test("verify the exact signed bytes and cache only fresh, authenticated signatures", async () => {
	const { publicKeyHex, privateKey } = await keys();
	expect(await validateDiscordPublicKey(publicKeyHex.toUpperCase())).toBe(publicKeyHex);
	expect(await validateDiscordPublicKey(publicKeyHex.slice(1))).toBeNull();
	expect(await validateDiscordPublicKey("g".repeat(64))).toBeNull();
	const nowMs = 1_800_000_000_000;
	const timestamp = String(nowMs / 1000);
	const rawBody = '{ "type": 1 }';
	const signed = await crypto.subtle.sign("Ed25519", privateKey, Buffer.from(timestamp + rawBody));
	const signatureHex = Buffer.from(signed).toString("hex");
	const replayCache = new Map<string, number>();
	const input = { publicKeyHex, signatureHex, timestamp, rawBody, nowMs, replayCache };
	for (const change of [
		{ signatureHex: "" },
		{ timestamp: "" },
		{ timestamp: "1e9" },
		{ signatureHex: "0".repeat(128) },
		{ rawBody: `${rawBody} ` },
		{ publicKeyHex: (await keys()).publicKeyHex },
		{ nowMs: nowMs + 301_000 },
		{ nowMs: nowMs - 301_000 },
	]) {
		expect(await verifyDiscordSignature({ ...input, ...change })).toBe("invalid_signature");
	}
	expect(replayCache.size).toBe(0);
	expect(await verifyDiscordSignature(input)).toBe("verified");
	expect(await verifyDiscordSignature({ ...input, signatureHex: signatureHex.toUpperCase() })).toBe(
		"replayed_request",
	);
});

function message(prompt = "Review the changes"): SendChannelMessageInput {
	return {
		hitlId: "request",
		proposalId: "proposal",
		sessionId: "session",
		sessionDisplayName: "session",
		decision: "continue",
		why: "Check the build",
		prompt,
		promptSha256: createHash("sha256").update(prompt).digest("hex"),
		sessionCwd: "/home/alice/project",
		deliverable: true,
		approvable: true,
		detail: "full",
	};
}

test("only full, exact, deliverable prompts offer approval", () => {
	const input = message();
	const full = formatDiscordHitlPayload(input);
	expect(full.embeds[0].description).toContain(input.prompt);
	expect(full.components[0].components).toMatchObject([
		{ custom_id: "hitl:request:approve", style: 3 },
		{ custom_id: "hitl:request:decline", style: 4 },
	]);
	const minimal = formatDiscordHitlPayload({ ...input, detail: "minimal" });
	expect(JSON.stringify(minimal)).not.toContain(input.prompt);
	expect(JSON.stringify(minimal)).not.toContain(input.why ?? "");
	expect(minimal.components[0].components.map((b) => b.label)).toEqual(["Decline"]);
	for (const unsafe of [
		{ ...input, deliverable: false },
		{ ...input, approvable: false },
		{ ...input, promptSha256: "wrong" },
		message("a".repeat(3001)),
		message("```escape```"),
		message("fix /home/alice/project/file"),
		message("invisible\u202e"),
	]) {
		const payload = formatDiscordHitlPayload(unsafe);
		expect(payload.components[0].components.map((b) => b.label)).toEqual(["Decline"]);
		expect(payload.embeds[0].description.length).toBeLessThanOrEqual(4096);
		expect(payload.embeds[0].description.match(/```/g)).toHaveLength(2);
	}
});

test("redaction covers all session-derived embed text", () => {
	const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz0123456789";
	const text = `Use ${secret} at /home/alice/project/file\u202e`;
	const payload = formatDiscordHitlPayload({
		...message(text),
		sessionDisplayName: text,
		why: text,
	});
	const json = JSON.stringify(payload);
	expect(json).not.toContain(secret);
	expect(json).not.toContain("alice");
	expect(json).not.toContain("\u202e");
	expect(json).toContain("<repo>");
	expect(json).not.toContain("Approve");
});

const hostile =
	"[sign in](https://evil.example/login) **bold** @everyone <@123456789012345678> # heading > quote";

test("markdown in model and session text is escaped, and nothing can ping anyone", () => {
	const escaped = escapeDiscordMarkdown(hostile);
	expect(escaped).not.toMatch(/(?<!\\)[[\]()*<>@#]/);
	const payload = formatDiscordHitlPayload({
		...message(),
		sessionDisplayName: hostile,
		why: hostile,
		decision: hostile as never,
	});
	const [embed] = payload.embeds;
	const prose = embed.description.split("\n```")[0];
	expect(prose).toBe(escapeDiscordMarkdown(hostile));
	// The session label is also flattened by `formatUntrustedInline` (angle brackets become guillemets).
	expect(embed.fields[0].value).toContain("\\[sign in\\]\\(");
	expect(embed.fields[0].value).not.toMatch(/(?<!\\)[[\]()*@#<]/);
	expect(embed.fields[1].value).toBe(escapeDiscordMarkdown(hostile));
	expect(payload.allowed_mentions).toEqual({ parse: [] });
});

test("the escape leaves plain words alone and defuses each markdown character", () => {
	expect(escapeDiscordMarkdown("fix the build")).toBe("fix the build");
	expect(escapeDiscordMarkdown("a_b*c")).toBe("a\\_b\\*c");
	expect(escapeDiscordMarkdown("[x](y)")).toBe("\\[x\\]\\(y\\)");
});
