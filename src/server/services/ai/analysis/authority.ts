/**
 * Whether a run's requester may still run it (AGEN-165, D5). Judged again at execution and before every model
 * call, from the database, never from what was true at creation:
 *
 *  - a user requester exists, isn't disabled and has no forced password change; their current role is used;
 *  - a key requester's key is active; an owned key counts as its owner (same checks), else the key's own role
 *    (admin in solo with `manage`, in team only when kept on the admin service key list);
 *  - a requester with neither passes only under DISABLE_AUTH;
 *  - `canReadSession` holds for every session the run includes.
 */
import { eq, inArray } from "drizzle-orm";
import type { Actor } from "../../../auth/actor.js";
import { config } from "../../../config.js";
import { apiKeys, sessions, users } from "../../../db/schema/index.js";
import { canReadSession } from "../../authorization.js";
import { getModeOn } from "../../instance-mode.js";
import { getAdminServiceKeyIds } from "../../service-key-lists.js";

export interface RunRequester {
	requestedByUserId: string | null;
	requestedByKeyId: string | null;
}

async function personRole(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle
	tx: any,
	userId: string,
): Promise<"admin" | "member" | null> {
	const [user] = await tx
		.select({ role: users.role, disabledAt: users.disabledAt, must: users.mustChangePassword })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);
	if (!user || user.disabledAt || user.must) return null;
	return user.role === "admin" ? "admin" : "member";
}

export async function rejudgeRunAuthority(
	run: RunRequester,
	includedSessionIds: readonly string[],
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle
	tx: any,
): Promise<boolean> {
	const mode = await getModeOn(tx);
	let userId = run.requestedByUserId;
	let role: "admin" | "member" | null = null;
	if (run.requestedByKeyId !== null) {
		// A key that started the run must still be active, whoever it now speaks for: revoking it stops the run.
		const [key] = await tx
			.select({ active: apiKeys.isActive, owner: apiKeys.ownerUserId, scopes: apiKeys.scopes })
			.from(apiKeys)
			.where(eq(apiKeys.id, run.requestedByKeyId))
			.limit(1);
		if (!key || !key.active) return false;
		if (userId !== null) {
			// A person's own run: the key was only the way in.
		} else if (key.owner) userId = key.owner;
		else {
			const manage = String(key.scopes).includes('"manage"') || String(key.scopes).includes('"*"');
			if (mode === "solo") role = manage ? "admin" : "member";
			else {
				const kept = await getAdminServiceKeyIds(tx);
				role = manage && kept.includes(run.requestedByKeyId) ? "admin" : "member";
			}
		}
	}
	if (userId !== null) {
		role = await personRole(tx, userId);
		if (role === null) return false;
	} else if (run.requestedByKeyId === null) {
		if (!config.disableAuth) return false;
		role = "admin";
	}
	if (role === null) return false;
	const actor: Actor = { userId, label: userId ? "user" : "anonymous", role, mode };
	if (includedSessionIds.length === 0) return true;
	const owners = await tx
		.select({ sessionId: sessions.sessionId, ownerUserId: sessions.ownerUserId })
		.from(sessions)
		.where(inArray(sessions.sessionId, [...includedSessionIds]));
	if (owners.length !== new Set(includedSessionIds).size) return false;
	return owners.every((s: { ownerUserId: string | null }) =>
		canReadSession(actor, { ownerUserId: s.ownerUserId ?? null }),
	);
}
