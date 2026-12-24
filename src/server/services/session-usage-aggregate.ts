/**
 * `GET /sessions/usage` (AGEN-164, Decision 19): lifetime usage totals of the sessions whose usage was updated
 * inside the window, scoped by the same owner and machine grammars as the stats, narrowed to what the viewer may
 * read. Two statements, no `events` read; window functions give the totals and the `other` remainder before
 * the LIMIT, so at most 21 and 10 rows reach JavaScript. A 150 s cache (stale-while-revalidate for another
 * 150 s) keeps the dashboard's 120 s poll off the database.
 */
import { type SQL, and, sql } from "drizzle-orm";
import type { HostScope } from "../../shared/machine-scope.js";
import type { OwnerScope } from "../../shared/owner-scope.js";
import type {
	UsageAggregate,
	UsageAggregateModel,
	UsageAggregateSession,
} from "../../shared/types.js";
import type { Actor } from "../auth/actor.js";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { sessions } from "../db/schema/index.js";
import { executeRows } from "../db/sql-helpers.js";
import { createInFlight } from "../util/in-flight.js";
import { runInOwnTurn } from "../util/own-turn.js";
import { observeWsRevalidation } from "../ws/revalidation.js";
import { hostScopeCondition } from "./effective-machine.js";
import { ownerScopeCondition } from "./session-tracker.js";
import { usageReadCondition, usageVisibilityClass } from "./session-usage-access.js";
import { bumpUsageCounter } from "./session-usage-counters.js";
import { bumpUsageAccessVersion, usageAccessVersion } from "./session-usage-version.js";
import { toDbTimestamp } from "./util/db-time.js";

export const USAGE_AGGREGATE_MODELS_MAX = 20;
export const USAGE_AGGREGATE_SESSIONS_MAX = 10;
export const USAGE_AGGREGATE_DEFAULT_DAYS = 30;
export const USAGE_AGGREGATE_TTL_MS = 150_000;
export const USAGE_AGGREGATE_STALE_MS = 150_000;
/**
 * On Postgres the access fence is per process (a revalidation on one replica doesn't reach another), so an entry
 * lives 15 s and is never served stale: a reader who just lost access can see usage on another replica for at
 * most that long. SQLite is one process and keeps the longer window with the local fence.
 */
export const USAGE_AGGREGATE_PG_TTL_MS = 15_000;
const DEGRADED_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 256;
const MICRO = 1_000_000;

type AggregateBody = Omit<UsageAggregate, "ownerScope" | "hostFilter">;

export interface AggregateQuery {
	actor: Actor;
	owner: OwnerScope | undefined;
	host: HostScope | undefined;
	days: number;
	/** What the caller echoes back, folded into the cache key. */
	ownerEcho: string;
	hostEcho: string;
}

const D = () => sql.raw(config.dialect === "postgres" ? "DOUBLE PRECISION" : "REAL");
const TOKENS = sql`(u.input_tokens + u.cache_read_tokens + u.cache_write_5m_tokens + u.cache_write_1h_tokens + u.output_tokens)`;

interface Group {
	tokens: number;
	cost: number;
	priced: number;
	unpriced: number;
	lower: number;
}

function costOf(g: Group): { estCostUsd: number | null; costLowerBound: boolean } {
	return {
		estCostUsd: g.priced > 0 ? g.cost / MICRO : null,
		costLowerBound: g.lower > 0 || (g.priced > 0 && g.unpriced > 0),
	};
}

const num = (v: unknown): number => {
	const n = Number(v ?? 0);
	return Number.isFinite(n) ? Math.max(0, n) : 0;
};

function emptyBody(sinceIso: string, degraded?: true): AggregateBody {
	return {
		since: sinceIso,
		totals: {
			sessions: 0,
			totalTokens: 0,
			estCostUsd: null,
			costLowerBound: false,
			unpricedTokens: 0,
		},
		byModel: [],
		topSessions: [],
		...(degraded ? { degraded } : {}),
	};
}

let computeHook: (() => void) | null = null;
/** Tests only: runs at the start of every computation, and may throw to model a database error. */
export function _setUsageAggregateComputeHookForTest(fn: (() => void) | null): void {
	computeHook = fn;
}

async function compute(q: AggregateQuery, sinceIso: string): Promise<AggregateBody> {
	computeHook?.();
	const readable = usageReadCondition(q.actor);
	if (readable === "none") return emptyBody(sinceIso);
	const conditions: SQL[] = [sql`u.updated_at >= ${sinceIso}`];
	const owner = ownerScopeCondition(q.owner);
	if (owner) conditions.push(owner);
	const host = hostScopeCondition(q.host);
	if (host) conditions.push(host);
	if (readable !== "all") conditions.push(readable);
	const where = and(...conditions) as SQL;
	// Only a filter that reads `sessions` needs the join; the unfiltered overview reads `session_usage` alone.
	const needsJoin = Boolean(owner || host || readable !== "all");
	const from = needsJoin
		? sql`FROM session_usage u JOIN ${sessions} ON ${sessions.sessionId} = u.session_id`
		: sql`FROM session_usage u`;
	const d = D();

	const modelRows = await executeRows<Record<string, unknown>>(
		getDb(),
		sql`SELECT u.model AS model,
			CAST(sum(${TOKENS}) AS ${d}) AS tokens,
			CAST(sum(coalesce(u.est_cost_micro_usd, 0)) AS ${d}) AS cost,
			count(u.est_cost_micro_usd) AS priced,
			CAST(sum(CASE WHEN u.est_cost_micro_usd IS NULL THEN ${TOKENS} ELSE 0 END) AS ${d}) AS unpriced,
			sum(CASE WHEN u.cost_lower_bound THEN 1 ELSE 0 END) AS lower,
			count(DISTINCT u.session_id) AS sessions,
			CAST(sum(sum(${TOKENS})) OVER () AS ${d}) AS all_tokens,
			CAST(sum(sum(coalesce(u.est_cost_micro_usd, 0))) OVER () AS ${d}) AS all_cost,
			sum(count(u.est_cost_micro_usd)) OVER () AS all_priced,
			CAST(sum(sum(CASE WHEN u.est_cost_micro_usd IS NULL THEN ${TOKENS} ELSE 0 END)) OVER () AS ${d}) AS all_unpriced,
			sum(sum(CASE WHEN u.cost_lower_bound THEN 1 ELSE 0 END)) OVER () AS all_lower,
			count(*) OVER () AS model_groups
			${from} WHERE ${where}
			GROUP BY u.model
			ORDER BY cost DESC, tokens DESC, u.model
			LIMIT ${USAGE_AGGREGATE_MODELS_MAX + 1}`,
	);
	// The top ten are chosen inside a subquery over `session_usage` (grouped by id alone); only those ten rows
	// are joined to `sessions` for their names.
	const sessionRows = await executeRows<Record<string, unknown>>(
		getDb(),
		sql`SELECT t.session_id AS session_id, ${sessions.displayName} AS display_name,
			t.tokens AS tokens, t.cost AS cost, t.priced AS priced, t.unpriced AS unpriced, t.lower AS lower,
			t.session_groups AS session_groups
			FROM (
				SELECT u.session_id AS session_id,
					CAST(sum(${TOKENS}) AS ${d}) AS tokens,
					CAST(sum(coalesce(u.est_cost_micro_usd, 0)) AS ${d}) AS cost,
					count(u.est_cost_micro_usd) AS priced,
					CAST(sum(CASE WHEN u.est_cost_micro_usd IS NULL THEN ${TOKENS} ELSE 0 END) AS ${d}) AS unpriced,
					sum(CASE WHEN u.cost_lower_bound THEN 1 ELSE 0 END) AS lower,
					count(*) OVER () AS session_groups
				${from} WHERE ${where}
				GROUP BY u.session_id
				ORDER BY cost DESC, tokens DESC, u.session_id
				LIMIT ${USAGE_AGGREGATE_SESSIONS_MAX}
			) t
			LEFT JOIN ${sessions} ON ${sessions.sessionId} = t.session_id
			ORDER BY t.cost DESC, t.tokens DESC, t.session_id`,
	);
	const first = modelRows[0];
	if (!first) return emptyBody(sinceIso);
	const groupOf = (r: Record<string, unknown>): Group => ({
		tokens: num(r.tokens),
		cost: num(r.cost),
		priced: num(r.priced),
		unpriced: num(r.unpriced),
		lower: num(r.lower),
	});
	const all: Group = {
		tokens: num(first.all_tokens),
		cost: num(first.all_cost),
		priced: num(first.all_priced),
		unpriced: num(first.all_unpriced),
		lower: num(first.all_lower),
	};
	const shown = modelRows.slice(0, USAGE_AGGREGATE_MODELS_MAX);
	const byModel: UsageAggregateModel[] = shown.map((r) => ({
		model: String(r.model),
		totalTokens: num(r.tokens),
		sessions: num(r.sessions),
		...costOf(groupOf(r)),
	}));
	const body: AggregateBody = {
		since: sinceIso,
		totals: {
			sessions: num(sessionRows[0]?.session_groups),
			totalTokens: all.tokens,
			unpricedTokens: all.unpriced,
			...costOf(all),
		},
		byModel,
		topSessions: sessionRows.map(
			(r): UsageAggregateSession => ({
				sessionId: String(r.session_id),
				displayName: (r.display_name as string | null) ?? null,
				totalTokens: num(r.tokens),
				...costOf(groupOf(r)),
			}),
		),
	};
	if (modelRows.length > USAGE_AGGREGATE_MODELS_MAX) {
		// Distinct sessions across the folded models (a session using two of them counts once).
		const shownModels = sql.join(
			shown.map((r) => sql`${String(r.model)}`),
			sql`, `,
		);
		const folded = await executeRows<Record<string, unknown>>(
			getDb(),
			sql`SELECT count(DISTINCT u.session_id) AS sessions ${from}
				WHERE ${where} AND u.model NOT IN (${shownModels})`,
		);
		const rest: Group = shown.reduce((acc, r) => {
			const g = groupOf(r);
			return {
				tokens: acc.tokens - g.tokens,
				cost: acc.cost - g.cost,
				priced: acc.priced - g.priced,
				unpriced: acc.unpriced - g.unpriced,
				lower: acc.lower - g.lower,
			};
		}, all);
		body.other = {
			model: "other",
			totalTokens: Math.max(0, rest.tokens),
			sessions: num(folded[0]?.sessions),
			...costOf({ ...rest, tokens: Math.max(0, rest.tokens), cost: Math.max(0, rest.cost) }),
		};
	}
	return body;
}

interface CacheEntry {
	body: AggregateBody;
	/** The access version the answer was built under; a different current value makes it a miss. */
	version: number;
	freshUntil: number;
	staleUntil: number;
}
const cache = new Map<string, CacheEntry>();
const shared = createInFlight<AggregateBody>();
let lastDegradedLogAt = 0;
let clockOverride: (() => number) | null = null;

/** Tests only. */
export function _setUsageAggregateClockForTest(fn: (() => number) | null): void {
	clockOverride = fn;
}
/** Tests only. */
export function _resetUsageAggregateCacheForTest(): void {
	cache.clear();
	lastDegradedLogAt = 0;
}
const nowMs = () => (clockOverride ?? Date.now)();

function remember(
	key: string,
	body: AggregateBody,
	ttlMs: number,
	staleMs: number,
	version: number,
) {
	cache.delete(key);
	cache.set(key, {
		body,
		version,
		freshUntil: nowMs() + ttlMs,
		staleUntil: nowMs() + ttlMs + staleMs,
	});
	while (cache.size > CACHE_MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

async function load(key: string, q: AggregateQuery): Promise<AggregateBody> {
	return shared(key, async () => {
		const builtUnder = usageAccessVersion();
		const sinceIso = toDbTimestamp(new Date(nowMs() - q.days * 86_400_000));
		try {
			const run = () => compute(q, sinceIso);
			const body = await (config.dialect === "sqlite" ? runInOwnTurn(run) : run());
			const pg = config.dialect === "postgres";
			remember(
				key,
				body,
				pg ? USAGE_AGGREGATE_PG_TTL_MS : USAGE_AGGREGATE_TTL_MS,
				pg ? 0 : USAGE_AGGREGATE_STALE_MS,
				builtUnder,
			);
			return body;
		} catch (err) {
			if (err instanceof Error && err.name === "OwnTurnBusyError") throw err;
			bumpUsageCounter("aggregateDegraded");
			if (nowMs() - lastDegradedLogAt >= 60_000) {
				lastDegradedLogAt = nowMs();
				console.error(
					JSON.stringify({
						kind: "usage_aggregate_degraded",
						level: "error",
						error: err instanceof Error ? err.name : "unknown",
					}),
				);
			}
			const body = emptyBody(sinceIso, true);
			remember(key, body, DEGRADED_TTL_MS, 0, builtUnder);
			return body;
		}
	});
}

/** The echo strings are caller-varied (a host name is free text), so the key space is bounded by hashing them. */
function cacheKey(q: AggregateQuery): string {
	const scope = new Bun.CryptoHasher("sha256")
		.update(`${q.ownerEcho}\u0000${q.hostEcho}`)
		.digest("hex")
		.slice(0, 24);
	return [usageVisibilityClass(q.actor), scope, q.days].join("|");
}

/** Tests only: how many keys the cache holds. */
export function _usageAggregateCacheSizeForTest(): number {
	return cache.size;
}

observeWsRevalidation(async () => {
	bumpUsageAccessVersion();
});

export async function getUsageAggregate(q: AggregateQuery): Promise<AggregateBody> {
	const key = cacheKey(q);
	const found = cache.get(key);
	const hit = found && found.version === usageAccessVersion() ? found : undefined;
	const t = nowMs();
	if (hit && t < hit.freshUntil) return hit.body;
	if (hit && t < hit.staleUntil) {
		void load(key, q).catch(() => {});
		return hit.body;
	}
	return load(key, q);
}
