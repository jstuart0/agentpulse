/**
 * What the unauthenticated Discord interactions endpoint may know before a
 * request is proven genuine: an in-memory index of active Discord channels by
 * application id, holding only non-secret fields (the application's public
 * key, the pinned guild and channel, the reviewer allowlist). The webhook URL
 * (a bearer secret) never enters it.
 *
 * The snapshot only picks which keys to try. It is never what authorizes a decision:
 * `readCurrentDiscordChannel` re-reads the channel after the signature verifies.
 *
 * Credentials are decrypted once per snapshot, not once per request, so an
 * anonymous caller costs a map lookup. The snapshot is dropped by every channel
 * write (`invalidateDiscordDirectory`) and, as a backstop for writers on another
 * replica, after `DIRECTORY_TTL_MS`.
 */
import { and, eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { notificationChannels } from "../../db/schema/index.js";
import { decryptSecretAsync } from "../ai/secrets.js";

/** A Discord snowflake id: a decimal string of 17 to 20 digits. */
export const SNOWFLAKE = /^\d{17,20}$/;

/** Reviewer allowlist bounds, enforced when a channel is saved. */
export const MAX_DISCORD_REVIEWERS = 10;

/** What is stored (encrypted) for a Discord channel. */
export interface StoredDiscordCredential {
	webhookUrl: string;
	publicKey: string;
	/** The application that owns the webhook, as Discord reported it at enrollment. */
	applicationId: string;
	/** Where the webhook posts, as Discord reported it at enrollment. A click from anywhere else is refused. */
	guildId: string;
	channelId: string;
	/** The Discord users who may Approve or Decline. Nobody else's click counts. */
	reviewerIds: string[];
}

export interface DiscordDirectoryEntry {
	/** The notification_channels row id. */
	id: string;
	userId: string;
	/** Null until a validly signed PING for this key has reached the endpoint. */
	verifiedAt: string | null;
	publicKey: string;
	applicationId: string;
	guildId: string;
	channelId: string;
	reviewerIds: readonly string[];
}

export function readStoredDiscordCredential(plaintext: string): StoredDiscordCredential | null {
	try {
		const value = JSON.parse(plaintext) as Partial<StoredDiscordCredential>;
		if (
			typeof value.webhookUrl !== "string" ||
			typeof value.publicKey !== "string" ||
			typeof value.applicationId !== "string" ||
			typeof value.guildId !== "string" ||
			typeof value.channelId !== "string" ||
			!Array.isArray(value.reviewerIds) ||
			!value.reviewerIds.every((id) => typeof id === "string")
		) {
			return null;
		}
		return value as StoredDiscordCredential;
	} catch {
		return null;
	}
}

function entryOf(
	row: { id: string; userId: string; verifiedAt: string | null },
	credential: StoredDiscordCredential,
): DiscordDirectoryEntry {
	return {
		id: row.id,
		userId: row.userId,
		verifiedAt: row.verifiedAt,
		publicKey: credential.publicKey,
		applicationId: credential.applicationId,
		guildId: credential.guildId,
		channelId: credential.channelId,
		reviewerIds: credential.reviewerIds,
	};
}

/**
 * The channel's authority as the database holds it right now: one row read and one decrypt, never the
 * snapshot. A decision is judged on this, because another replica may have removed a reviewer, unlinked or
 * deleted the channel since this process loaded its snapshot (invalidation is per process). Null when the
 * channel is gone, inactive or unreadable.
 */
export async function readCurrentDiscordChannel(id: string): Promise<DiscordDirectoryEntry | null> {
	const [row] = await getDb()
		.select()
		.from(notificationChannels)
		.where(
			and(
				eq(notificationChannels.id, id),
				eq(notificationChannels.kind, "discord"),
				eq(notificationChannels.isActive, true),
			),
		)
		.limit(1);
	if (!row?.credentialCiphertext) return null;
	try {
		const credential = readStoredDiscordCredential(
			await decryptSecretAsync(row.credentialCiphertext),
		);
		return credential ? entryOf(row, credential) : null;
	} catch {
		return null;
	}
}

const DIRECTORY_TTL_MS = 60_000;

interface Snapshot {
	loadedAtMs: number;
	byApplication: Map<string, DiscordDirectoryEntry[]>;
}

let snapshot: Snapshot | null = null;
let loading: Promise<Snapshot> | null = null;
let generation = 0;

/** Drop the snapshot. Called by every write to a Discord channel row. */
export function invalidateDiscordDirectory(): void {
	snapshot = null;
	loading = null;
	generation++;
}

async function load(): Promise<Snapshot> {
	const startedGeneration = generation;
	const rows = await getDb()
		.select()
		.from(notificationChannels)
		.where(and(eq(notificationChannels.kind, "discord"), eq(notificationChannels.isActive, true)));
	const byApplication = new Map<string, DiscordDirectoryEntry[]>();
	for (const row of rows) {
		if (!row.credentialCiphertext) continue;
		let credential: StoredDiscordCredential | null = null;
		try {
			credential = readStoredDiscordCredential(await decryptSecretAsync(row.credentialCiphertext));
		} catch {
			// An undecryptable credential (a rotated secrets key) is simply not served.
		}
		if (!credential) continue;
		const entry = entryOf(row, credential);
		byApplication.set(entry.applicationId, [
			...(byApplication.get(entry.applicationId) ?? []),
			entry,
		]);
	}
	const fresh: Snapshot = { loadedAtMs: Date.now(), byApplication };
	// A write that landed while we were reading makes this answer possibly stale: serve it once, keep none.
	if (startedGeneration === generation) snapshot = fresh;
	return fresh;
}

async function current(): Promise<Snapshot> {
	if (snapshot && Date.now() - snapshot.loadedAtMs < DIRECTORY_TTL_MS) return snapshot;
	if (!loading) {
		const pending: Promise<Snapshot> = load().finally(() => {
			if (loading === pending) loading = null;
		});
		loading = pending;
	}
	return loading;
}

/** The active Discord channels registered for this application id (possibly none). */
export async function discordChannelsForApplication(
	applicationId: string,
): Promise<DiscordDirectoryEntry[]> {
	return (await current()).byApplication.get(applicationId) ?? [];
}
