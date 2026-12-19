import { createHash } from "node:crypto";
import { WATCHER_REPORT_PREFIX } from "../../../shared/types.js";
import { formatUntrustedInline } from "../ai/untrusted-text.js";
import { getDiscordChannelCredential } from "./channels-service.js";
import { SNOWFLAKE } from "./discord-directory.js";
import { redactForTelegram } from "./telegram-text.js";
import {
	type ChannelDeliveryResult,
	type NotificationChannelAdapter,
	type SendChannelMessageInput,
	encodeHitlCallbackData,
} from "./types.js";

const hosts = new Set(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]);
const webhookPath = /^\/api(?:\/v\d+)?\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{32,128}$/;

export function validateDiscordWebhookUrl(value: string): string | null {
	if (typeof value !== "string" || !URL.canParse(value)) return null;
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		!hosts.has(url.host) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!webhookPath.test(url.pathname)
	) {
		return null;
	}
	return url.origin + url.pathname;
}

/**
 * Where a webhook posts and which application owns it, as Discord itself says
 * (`GET` on the webhook URL needs no other credential). Interactive buttons only
 * work for an application-owned webhook, so one without an application id is
 * refused. Null on any failure; the answer is never trusted beyond its three
 * snowflake ids.
 */
export async function fetchDiscordWebhookInfo(
	webhookUrl: string,
): Promise<{ applicationId: string; guildId: string; channelId: string } | null> {
	try {
		const response = await fetch(webhookUrl, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) return null;
		const body = (await response.json()) as Record<string, unknown>;
		const ids = [body.application_id, body.guild_id, body.channel_id];
		if (!ids.every((id) => typeof id === "string" && SNOWFLAKE.test(id))) return null;
		const [applicationId, guildId, channelId] = ids as string[];
		return { applicationId, guildId, channelId };
	} catch {
		// Transport errors can contain the secret webhook URL: say nothing about them.
		return null;
	}
}

/**
 * Make text from a model or a session harmless as Discord markdown: no masked
 * links, emphasis, headings, quotes, mentions or custom emoji can be formed.
 * (Code fences are handled by `clean`, which keeps the prompt block intact.)
 */
export function escapeDiscordMarkdown(text: string): string {
	return text.replace(/[\\*_~`|>[\]()<@#:-]/g, "\\$&");
}

async function importKey(hex: string) {
	if (typeof hex !== "string" || !/^[a-f0-9]{64}$/i.test(hex)) return null;
	return crypto.subtle
		.importKey("raw", Buffer.from(hex, "hex"), { name: "Ed25519" }, false, ["verify"])
		.catch(() => null);
}

export async function validateDiscordPublicKey(hex: string) {
	return (await importKey(hex)) ? hex.toLowerCase() : null;
}

export function validDiscordHeaders(signature: string, timestamp: string, nowMs = Date.now()) {
	return (
		/^[a-f0-9]{128}$/i.test(signature) &&
		/^\d+$/.test(timestamp) &&
		Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) <= 300
	);
}

const signatures = new Map<string, number>();

export async function verifyDiscordSignature({
	publicKeyHex,
	signatureHex,
	timestamp,
	rawBody,
	nowMs = Date.now(),
	replayCache = signatures,
}: {
	publicKeyHex: string;
	signatureHex: string;
	timestamp: string;
	rawBody: string | Uint8Array;
	nowMs?: number;
	replayCache?: Map<string, number>;
}) {
	if (!validDiscordHeaders(signatureHex, timestamp, nowMs)) return "invalid_signature";
	const key = await importKey(publicKeyHex);
	if (!key) return "invalid_signature";
	const body = typeof rawBody === "string" ? Buffer.from(rawBody) : rawBody;
	const signed = Buffer.concat([Buffer.from(timestamp), body]);
	const valid = await crypto.subtle
		.verify("Ed25519", key, Buffer.from(signatureHex, "hex"), signed)
		.catch(() => false);
	if (!valid) return "invalid_signature";

	// Only authenticated signatures can consume cache space. Check and insert synchronously.
	const id = signatureHex.toLowerCase();
	if ((replayCache.get(id) ?? -1) >= nowMs) return "replayed_request";
	for (const [signature, expires] of replayCache) {
		if (expires >= nowMs && replayCache.size < 10_000) break;
		replayCache.delete(signature);
	}
	replayCache.set(id, nowMs + 600_000);
	return "verified";
}

function buttons(hitlId: string | null, approve: boolean) {
	const actions = approve ? (["approve", "decline"] as const) : (["decline"] as const);
	const components = actions.map((action) => ({
		type: 2,
		style: action === "approve" ? 3 : 4,
		label: action === "approve" ? "Approve" : "Decline",
		custom_id: hitlId ? encodeHitlCallbackData({ hitlId, action }) : `test:noop:${action}`,
	}));
	return [{ type: 1, components }];
}

function clean(text: string, cwd?: string | null) {
	return redactForTelegram(text, { cwd }).replace(/`{3,}/g, (run) => run.split("").join(" "));
}

/** `clean`, then escaped for prose positions (anywhere outside the prompt's code fence). */
function cleanProse(text: string, cwd?: string | null) {
	return escapeDiscordMarkdown(clean(text, cwd));
}

/** Nothing we send may ping anyone, whatever a session's text says. */
const NO_MENTIONS = { parse: [] as string[] };

export function formatDiscordHitlPayload(input: SendChannelMessageInput) {
	const label = formatUntrustedInline(input.sessionDisplayName ?? input.sessionId.slice(0, 8));
	const embed = {
		title: "AgentPulse · Review proposal",
		color: 0x5865f2,
		fields: [
			{ name: "Session", value: cleanProse(label, input.sessionCwd).slice(0, 512) || "Unnamed" },
			{ name: "Decision", value: escapeDiscordMarkdown(input.decision).slice(0, 512) },
		],
		description: "Review the proposal in the dashboard.",
	};
	let approve = false;
	if (input.detail === "full" && input.prompt.trim()) {
		const why = cleanProse(input.why ?? "", input.sessionCwd).slice(0, 950);
		const shown = clean(input.prompt, input.sessionCwd);
		const truncated = shown.length > 3000;
		const hashMatches = createHash("sha256").update(shown).digest("hex") === input.promptSha256;
		approve =
			input.deliverable && input.approvable && !truncated && shown === input.prompt && hashMatches;
		embed.description = `${why}\n\`\`\`\n${truncated ? `${shown.slice(0, 2999)}…` : shown}\n\`\`\``;
	}
	return {
		embeds: [embed],
		components: buttons(input.hitlId, approve),
		allowed_mentions: NO_MENTIONS,
	};
}

async function post(channelId: string, payload: object): Promise<ChannelDeliveryResult> {
	const credential = await getDiscordChannelCredential(channelId);
	const url = credential && validateDiscordWebhookUrl(credential.webhookUrl);
	if (!url) return { ok: false, error: "Discord channel unavailable" };
	try {
		const response = await fetch(`${url}?wait=true&with_components=true`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) return { ok: false, error: `Discord returned HTTP ${response.status}` };
		const message = (await response.json()) as { id: string };
		return { ok: true, externalMessageId: message.id };
	} catch {
		// Transport errors can contain the secret webhook URL.
		return { ok: false, error: "Discord delivery failed" };
	}
}

export const discordAdapter: NotificationChannelAdapter = {
	kind: "discord",
	isConfigured: () => true,
	send(channel, input) {
		return post(channel.id, formatDiscordHitlPayload(input));
	},
	sendReport(channel, input) {
		const label = formatUntrustedInline(input.sessionLabel ?? input.sessionId.slice(0, 8));
		const title = `${WATCHER_REPORT_PREFIX} ${input.verdict} · ${cleanProse(label, input.sessionCwd)}`;
		const description =
			input.detail === "full" ? cleanProse(input.why, input.sessionCwd).slice(0, 4096) : undefined;
		return post(channel.id, {
			embeds: [{ title: title.slice(0, 256), description, url: input.dashboardUrl ?? undefined }],
			allowed_mentions: NO_MENTIONS,
		});
	},
};

export function sendDiscordTest(channelId: string) {
	return post(channelId, {
		embeds: [{ title: "AgentPulse test", description: "These buttons only confirm delivery." }],
		components: buttons(null, true),
		allowed_mentions: NO_MENTIONS,
	});
}
