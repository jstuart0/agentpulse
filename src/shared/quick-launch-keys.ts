/** The storage key of a pending quick-launch attempt, the one constant sign-out needs, so the always-loaded code stays small. */

export const PENDING_KEY_PREFIX = "agentpulse.quickLaunch.pending.";

export interface PendingStorage {
	readonly length: number;
	key(index: number): string | null;
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** Sign-out: every viewer's pending attempt. */
export function purgeAllPending(storage: PendingStorage): void {
	try {
		const keys: string[] = [];
		for (let i = 0; i < storage.length; i++) {
			const key = storage.key(i);
			if (key?.startsWith(PENDING_KEY_PREFIX)) keys.push(key);
		}
		for (const key of keys) storage.removeItem(key);
	} catch {
		// an unusable store holds nothing to purge
	}
}
