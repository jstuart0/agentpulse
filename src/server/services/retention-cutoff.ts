import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { settings } from "../db/schema/index.js";

export const EVENTS_RETENTION_SETTING_KEY = "eventsRetentionDays";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The oldest a piece of derived data may be and still be kept or served: its own fixed window, or the
 * positive event-retention window if that is shorter. Zero or negative event retention means "never delete
 * events", so the fixed window applies alone.
 */
export function derivedDataCutoffMs(
	now: Date,
	fixedMs: number,
	eventRetentionDays: number,
): number {
	const window = eventRetentionDays > 0 ? Math.min(fixedMs, eventRetentionDays * DAY_MS) : fixedMs;
	return now.getTime() - window;
}

/** The event-retention setting in whole days; 0 when unset, zero or negative (disabled). */
export async function readEventRetentionDays(): Promise<number> {
	const [row] = await getDb()
		.select()
		.from(settings)
		.where(eq(settings.key, EVENTS_RETENTION_SETTING_KEY))
		.limit(1);
	const n = typeof row?.value === "number" ? row.value : Number(row?.value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
