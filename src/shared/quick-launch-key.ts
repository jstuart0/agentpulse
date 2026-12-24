import { PENDING_KEY_PREFIX } from "./quick-launch-keys.js";

export const PENDING_TTL_MS = 60 * 60 * 1000;

export function quickLaunchKey(viewer: string): string {
	return `${PENDING_KEY_PREFIX}${viewer}`;
}
