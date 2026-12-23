import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
	ADDITIVE_RUN_KEY,
	type NormalizedUsageEntry,
	type ParsedUsageReport,
	USAGE_COUNTER_MAX,
	USAGE_FAMILIES,
	USAGE_MAX_MODELS_PER_SESSION,
	USAGE_MAX_ROWS_PER_SESSION,
	type UsageSource,
} from "../../shared/agent-usage.js";
import type {
	SessionUsageBrief,
	SessionUsageDetail,
	SessionUsageRow,
	SessionUsageSummary,
} from "../../shared/types.js";
import type { Actor } from "../auth/actor.js";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { sessionUsage, sessionUsageRuns } from "../db/schema/index.js";
import { executeRows } from "../db/sql-helpers.js";
import { withTransaction } from "../db/with-transaction.js";
import { estimateUsageCostMicroUsd } from "./ai/llm/pricing.js";
import { resolveSessionOwnerInfo } from "./session-ownership.js";
import { canReadUsage } from "./session-usage-access.js";
import { bumpUsageCounter } from "./session-usage-counters.js";
import { lockSessionUsage } from "./session-usage-lock.js";
/**
 * The only writer of session_usage and session_usage_runs, and their per-session readers (AGEN-164;
 * session-usage-writers.guard.test.ts holds the "only" part).
 *
 * `recordUsage` makes ONE `withTransaction` call; nothing but database statements runs inside it, so parsing,
 * the name rule and pricing happen before the caller gets here. Serialization (parent Decision 5): on SQLite
 * `withTransaction` already serializes every transaction through its slot; on Postgres the transaction first
 * takes a per-session advisory lock, and an ingest-source write also locks the `sessions` row (FOR UPDATE),
 * because every owner writer updates that row.
 */
import { bumpUsageAccessVersion } from "./session-usage-version.js";
import { toDbTimestamp } from "./util/db-time.js";

export type UsageAttribution =
	| { kind: "ingest"; judgedOwnerUserId: string | null; judgedIngestKeyId: string | null }
	| { kind: "managed"; supervisorId: string };

export interface RecordUsageInput {
	sessionId: string;
	source: UsageSource;
	/** Already parsed (parseUsageReport) and bounded; its entries carry normalized counters. */
	report: ParsedUsageReport;
	nowMs: number;
	attribution: UsageAttribution;
}

export type UsageRefusal =
	| "managed"
	| "attributionChanged"
	| "session_not_owned"
	| "session_missing";

export type RecordUsageResult =
	| { status: "recorded"; recorded: number }
	| { status: "replay"; recorded: 0 }
	| { status: "refused"; reason: UsageRefusal; recorded: 0 };

// ---- test seams (exported for tests only; check-no-test-seam-leaks.ts) ----------------------------
let beforeTransactionHook: (() => Promise<void> | void) | null = null;
let afterRecheckHook: (() => Promise<void> | void) | null = null;
let afterReceiptHook: (() => Promise<void> | void) | null = null;
export function _setBeforeUsageTransactionHookForTest(fn: (() => Promise<void> | void) | null) {
	beforeTransactionHook = fn;
}
export function _setAfterRecheckHookForTest(fn: (() => Promise<void> | void) | null) {
	afterRecheckHook = fn;
}
export function _setAfterReceiptHookForTest(fn: (() => Promise<void> | void) | null) {
	afterReceiptHook = fn;
}

const COUNTER_FIELDS = [
	"inputTokens",
	"cacheReadTokens",
	"cacheWrite5mTokens",
	"cacheWrite1hTokens",
	"outputTokens",
	"reasoningTokens",
] as const;
type CounterField = (typeof COUNTER_FIELDS)[number];

interface UsageRowValues {
	sessionId: string;
	model: string;
	runKey: string;
	source: string;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	contextTokens: number | null;
	contextWindow: number | null;
	estCostMicroUsd: number | null;
	costLowerBound: boolean;
	observedAt: string | null;
	updatedAt: string;
}

const INGEST_SOURCES: readonly UsageSource[] = ["codex_observer", "claude_relay"];

function rowKey(model: string, runKey: string): string {
	return `${model}\u0000${runKey}`;
}

function clampCounter(n: number): number {
	return Math.min(USAGE_COUNTER_MAX, Math.max(0, n));
}

/** Context from the newer `observed_at` (equal: the incoming report); a value is never replaced by null. */
function mergeContext(
	existing: UsageRowValues | undefined,
	entry: NormalizedUsageEntry,
	observedAt: string,
): Pick<UsageRowValues, "contextTokens" | "contextWindow" | "observedAt"> {
	if (!existing) {
		return {
			contextTokens: entry.contextTokens,
			contextWindow: entry.contextWindow,
			observedAt,
		};
	}
	const incomingNewer = existing.observedAt === null || observedAt >= existing.observedAt;
	const pick = (stored: number | null, incoming: number | null) =>
		incomingNewer ? (incoming ?? stored) : (stored ?? incoming);
	return {
		contextTokens: pick(existing.contextTokens, entry.contextTokens),
		contextWindow: pick(existing.contextWindow, entry.contextWindow),
		observedAt: incomingNewer ? observedAt : existing.observedAt,
	};
}

function priceRow(row: UsageRowValues): void {
	const cost = estimateUsageCostMicroUsd(row.model, row);
	row.estCostMicroUsd = cost?.microUsd ?? null;
	row.costLowerBound = cost?.lowerBound ?? false;
}

interface MergeOutcome {
	/** Rows to upsert: for cumulative, the merged values; for additive, the delta counters + merged cost. */
	writes: UsageRowValues[];
	capDropped: number;
	sourceConflict: number;
}

/**
 * Several run keys of one model in one additive report share one stored row (`~additive`), so their deltas are
 * summed before the row is priced and written. Writing them one by one let the last delta replace the others.
 */
function foldAdditiveByModel(entries: NormalizedUsageEntry[]): NormalizedUsageEntry[] {
	const byModel = new Map<string, NormalizedUsageEntry>();
	for (const e of entries) {
		const prior = byModel.get(e.model);
		if (!prior) {
			byModel.set(e.model, { ...e });
			continue;
		}
		for (const f of COUNTER_FIELDS) {
			const k = f as CounterField;
			prior[k] = clampCounter(prior[k] + e[k]);
		}
		prior.contextTokens = e.contextTokens ?? prior.contextTokens;
		prior.contextWindow = e.contextWindow ?? prior.contextWindow;
	}
	return [...byModel.values()];
}

function mergeEntries(
	input: RecordUsageInput,
	existingRows: UsageRowValues[],
	entries: NormalizedUsageEntry[],
	nowIso: string,
): MergeOutcome {
	const { report, source, sessionId } = input;
	const additive = report.merge === "additive";
	const observedAt = report.observedAt ?? new Date(input.nowMs).toISOString();
	const byKey = new Map(existingRows.map((r) => [rowKey(r.model, r.runKey), r]));
	const models = new Set(existingRows.map((r) => r.model));
	let rowCount = existingRows.length;
	let capDropped = 0;
	let sourceConflict = 0;
	const writes = new Map<string, UsageRowValues>();

	for (const entry of additive ? foldAdditiveByModel(entries) : entries) {
		const runKey = additive ? ADDITIVE_RUN_KEY : entry.runKey;
		const key = rowKey(entry.model, runKey);
		const stored = byKey.get(key);
		if (stored && USAGE_FAMILIES[stored.source as UsageSource] !== USAGE_FAMILIES[source]) {
			sourceConflict += 1;
			continue;
		}
		if (
			!stored &&
			(rowCount >= USAGE_MAX_ROWS_PER_SESSION ||
				(!models.has(entry.model) && models.size >= USAGE_MAX_MODELS_PER_SESSION))
		) {
			capDropped += 1;
			continue;
		}
		const base = byKey.get(key);
		const merged: UsageRowValues = {
			sessionId,
			model: entry.model,
			runKey,
			source,
			inputTokens: 0,
			cacheReadTokens: 0,
			cacheWrite5mTokens: 0,
			cacheWrite1hTokens: 0,
			outputTokens: 0,
			reasoningTokens: 0,
			...mergeContext(base, entry, observedAt),
			estCostMicroUsd: null,
			costLowerBound: false,
			updatedAt: nowIso,
		};
		for (const f of COUNTER_FIELDS) {
			const incoming = entry[f as CounterField];
			const prior = base?.[f] ?? 0;
			merged[f] = clampCounter(additive ? prior + incoming : Math.max(prior, incoming));
		}
		priceRow(merged);
		if (stored && !writes.has(key) && !changed(stored, merged)) continue;
		// An additive write sends only the delta counters; the upsert adds them to the stored row.
		const toWrite = { ...merged };
		if (additive) {
			for (const f of COUNTER_FIELDS) toWrite[f] = entry[f as CounterField];
		}
		if (!stored && !byKey.has(key)) {
			rowCount += 1;
			models.add(entry.model);
		}
		byKey.set(key, merged);
		writes.set(key, toWrite);
	}
	return { writes: [...writes.values()], capDropped, sourceConflict };
}

function changed(a: UsageRowValues, b: UsageRowValues): boolean {
	return (
		COUNTER_FIELDS.some((f) => a[f] !== b[f]) ||
		a.contextTokens !== b.contextTokens ||
		a.contextWindow !== b.contextWindow ||
		a.source !== b.source ||
		a.estCostMicroUsd !== b.estCostMicroUsd
	);
}

/** Two-argument max/greatest of the stored and incoming value. */
function maxOf(col: SQL, incoming: SQL): SQL {
	return config.dialect === "postgres"
		? sql`GREATEST(${col}, ${incoming})`
		: sql`max(${col}, ${incoming})`;
}

/** The smaller of a value and a ceiling: the additive upsert is capped in SQL like `clampCounter` caps the price. */
function minOf(value: SQL, ceiling: SQL): SQL {
	return config.dialect === "postgres"
		? sql`LEAST(${value}, ${ceiling})`
		: sql`min(${value}, ${ceiling})`;
}

function fromStoredRow(r: Record<string, unknown>, sessionId: string): UsageRowValues {
	const n = (v: unknown) => Number(v ?? 0);
	const nn = (v: unknown) => (v === null || v === undefined ? null : Number(v));
	return {
		sessionId,
		model: String(r.model),
		runKey: String(r.runKey),
		source: String(r.source),
		inputTokens: n(r.inputTokens),
		cacheReadTokens: n(r.cacheReadTokens),
		cacheWrite5mTokens: n(r.cacheWrite5mTokens),
		cacheWrite1hTokens: n(r.cacheWrite1hTokens),
		outputTokens: n(r.outputTokens),
		reasoningTokens: n(r.reasoningTokens),
		contextTokens: nn(r.contextTokens),
		contextWindow: nn(r.contextWindow),
		estCostMicroUsd: nn(r.estCostMicroUsd),
		costLowerBound: Boolean(r.costLowerBound),
		observedAt: (r.observedAt as string | null) ?? null,
		updatedAt: String(r.updatedAt),
	};
}

async function recheck(
	// biome-ignore lint/suspicious/noExplicitAny: withTransaction's tx
	tx: any,
	input: RecordUsageInput,
): Promise<UsageRefusal | null> {
	const { sessionId, attribution } = input;
	if (attribution.kind === "ingest") {
		const forUpdate = config.dialect === "postgres" ? sql` FOR UPDATE` : sql``;
		const rows = await executeRows<{
			owner_user_id: string | null;
			ingest_key_id: string | null;
			managed: number | string;
		}>(
			tx,
			sql`SELECT s.owner_user_id AS owner_user_id, s.ingest_key_id AS ingest_key_id,
				(SELECT count(*) FROM managed_sessions m WHERE m.session_id = ${sessionId} OR m.provider_thread_id = ${sessionId}) AS managed
				FROM sessions s WHERE s.session_id = ${sessionId}${forUpdate}`,
		);
		const row = rows[0];
		if (!row) return "session_missing";
		if (Number(row.managed) > 0) return "managed";
		if (
			(row.owner_user_id ?? null) !== attribution.judgedOwnerUserId ||
			(row.ingest_key_id ?? null) !== attribution.judgedIngestKeyId
		) {
			return "attributionChanged";
		}
		return null;
	}
	const { owner } = await resolveSessionOwnerInfo(tx, sessionId);
	const { supervisorId: expected } = attribution;
	if (owner !== expected) return "session_not_owned";
	return null;
}

/** Records one parsed usage report. See the file header for the transaction contract. */
export async function recordUsage(input: RecordUsageInput): Promise<RecordUsageResult> {
	const { sessionId, source, report, nowMs, attribution } = input;
	const nowIso = toDbTimestamp(new Date(nowMs));
	await beforeTransactionHook?.();
	return withTransaction(async (tx): Promise<RecordUsageResult> => {
		await lockSessionUsage(tx, sessionId);
		const refusal = await recheck(tx, input);
		if (refusal) return { status: "refused", reason: refusal, recorded: 0 };
		await afterRecheckHook?.();

		if (attribution.kind === "managed") {
			const foreign = INGEST_SOURCES.filter((s) => USAGE_FAMILIES[s] !== USAGE_FAMILIES[source]);
			const gone: unknown[] = await tx
				.delete(sessionUsage)
				.where(and(eq(sessionUsage.sessionId, sessionId), inArray(sessionUsage.source, foreign)))
				.returning({ model: sessionUsage.model });
			bumpUsageCounter("ingestRowsSuperseded", gone.length);
		}

		let entries = report.entries;
		if (report.merge === "additive") {
			const keys = [...new Set(entries.map((e) => e.runKey))];
			const fresh = new Set<string>();
			for (const runKey of keys) {
				const got: unknown[] = await tx
					.insert(sessionUsageRuns)
					.values({ sessionId, runKey, createdAt: nowIso })
					.onConflictDoNothing()
					.returning({ runKey: sessionUsageRuns.runKey });
				if (got.length > 0) fresh.add(runKey);
			}
			await afterReceiptHook?.();
			if (fresh.size === 0) return { status: "replay", recorded: 0 };
			entries = entries.filter((e) => fresh.has(e.runKey));
		}

		const stored: Array<Record<string, unknown>> = await tx
			.select()
			.from(sessionUsage)
			.where(eq(sessionUsage.sessionId, sessionId));
		const existing = stored.map((r) => fromStoredRow(r, sessionId));
		const outcome = mergeEntries(input, existing, entries, nowIso);
		bumpUsageCounter("capDropped", outcome.capDropped);
		bumpUsageCounter("sourceConflict", outcome.sourceConflict);
		if (outcome.writes.length === 0) return { status: "recorded", recorded: 0 };

		const additive = report.merge === "additive";
		const u = sessionUsage;
		const counterSet = (col: SQL, name: string): SQL => {
			const incoming = sql.raw(`excluded.${name}`);
			return additive
				? minOf(sql`${col} + ${incoming}`, sql.raw(String(USAGE_COUNTER_MAX)))
				: maxOf(col, incoming);
		};
		await tx
			.insert(sessionUsage)
			.values(outcome.writes)
			.onConflictDoUpdate({
				target: [u.sessionId, u.model, u.runKey],
				set: {
					source: sql.raw("excluded.source"),
					inputTokens: counterSet(sql`${u.inputTokens}`, "input_tokens"),
					cacheReadTokens: counterSet(sql`${u.cacheReadTokens}`, "cache_read_tokens"),
					cacheWrite5mTokens: counterSet(sql`${u.cacheWrite5mTokens}`, "cache_write_5m_tokens"),
					cacheWrite1hTokens: counterSet(sql`${u.cacheWrite1hTokens}`, "cache_write_1h_tokens"),
					outputTokens: counterSet(sql`${u.outputTokens}`, "output_tokens"),
					reasoningTokens: counterSet(sql`${u.reasoningTokens}`, "reasoning_tokens"),
					contextTokens: sql.raw("excluded.context_tokens"),
					contextWindow: sql.raw("excluded.context_window"),
					estCostMicroUsd: sql.raw("excluded.est_cost_micro_usd"),
					costLowerBound: sql.raw("excluded.cost_lower_bound"),
					observedAt: sql.raw("excluded.observed_at"),
					updatedAt: sql.raw("excluded.updated_at"),
				},
			});
		return { status: "recorded", recorded: outcome.writes.length };
	});
}

// ---- readers -----------------------------------------------------------------------------------

const MICRO = 1_000_000;
const sumBillable = sql`(input_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens + output_tokens)`;
const D = config.dialect === "postgres" ? sql.raw("DOUBLE PRECISION") : sql.raw("REAL");

function clampSum(n: unknown): number {
	const v = Number(n ?? 0);
	return Number.isFinite(v) ? Math.min(9e15, Math.max(0, v)) : 0;
}

export function briefFrom(g: {
	tokens: number;
	cost: number;
	priced: number;
	unpriced: number;
	lower: number;
}): SessionUsageBrief {
	return {
		totalTokens: g.tokens,
		estCostUsd: g.priced > 0 ? g.cost / MICRO : null,
		costLowerBound: g.lower > 0 || (g.priced > 0 && g.unpriced > 0),
	};
}

const GROUP_CHUNK = 500;

/**
 * The brief usage of each readable row, one grouped statement per 500 ids. Rows the actor can't read are
 * dropped before any query. The only place a list or card row gets usage (session-usage-enrichment guard).
 */
export async function usageSummariesFor(
	actor: Actor,
	rows: ReadonlyArray<{ sessionId: string; ownerUserId: string | null }>,
): Promise<Map<string, SessionUsageBrief>> {
	const out = new Map<string, SessionUsageBrief>();
	const ids = rows.filter((r) => canReadUsage(actor, r)).map((r) => r.sessionId);
	for (let i = 0; i < ids.length; i += GROUP_CHUNK) {
		const chunk = ids.slice(i, i + GROUP_CHUNK);
		const found = await executeRows<Record<string, unknown>>(
			getDb(),
			sql`SELECT session_id AS session_id,
				CAST(sum(${sumBillable}) AS ${D}) AS tokens,
				CAST(sum(coalesce(est_cost_micro_usd, 0)) AS ${D}) AS cost,
				count(est_cost_micro_usd) AS priced,
				CAST(sum(CASE WHEN est_cost_micro_usd IS NULL THEN ${sumBillable} ELSE 0 END) AS ${D}) AS unpriced,
				sum(CASE WHEN cost_lower_bound THEN 1 ELSE 0 END) AS lower
				FROM session_usage WHERE session_id IN (${sql.join(
					chunk.map((c) => sql`${c}`),
					sql`, `,
				)})
				GROUP BY session_id`,
		);
		for (const g of found) {
			out.set(
				String(g.session_id),
				briefFrom({
					tokens: clampSum(g.tokens),
					cost: clampSum(g.cost),
					priced: Number(g.priced ?? 0),
					unpriced: clampSum(g.unpriced),
					lower: Number(g.lower ?? 0),
				}),
			);
		}
	}
	return out;
}

/** The stored rows and the full summary of one session, or null when it has none. Callers check access first. */
export async function usageDetailFor(sessionId: string): Promise<SessionUsageDetail | null> {
	const stored: Array<Record<string, unknown>> = await getDb()
		.select()
		.from(sessionUsage)
		.where(eq(sessionUsage.sessionId, sessionId));
	if (stored.length === 0) return null;
	const rows = stored.map((r) => fromStoredRow(r, sessionId));
	const billable = (r: UsageRowValues) =>
		r.inputTokens +
		r.cacheReadTokens +
		r.cacheWrite5mTokens +
		r.cacheWrite1hTokens +
		r.outputTokens;
	const priced = rows.filter((r) => r.estCostMicroUsd !== null);
	const unpriced = rows.filter((r) => r.estCostMicroUsd === null);
	const sum = (xs: UsageRowValues[], f: (r: UsageRowValues) => number) =>
		xs.reduce((a, r) => a + f(r), 0);
	const brief = briefFrom({
		tokens: sum(rows, billable),
		cost: sum(priced, (r) => r.estCostMicroUsd ?? 0),
		priced: priced.length,
		unpriced: sum(unpriced, billable),
		lower: rows.filter((r) => r.costLowerBound).length,
	});
	const byModelTokens = new Map<string, number>();
	for (const r of rows) byModelTokens.set(r.model, (byModelTokens.get(r.model) ?? 0) + billable(r));
	const models = [...byModelTokens.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 8)
		.map(([m]) => m);
	const latest = rows
		.filter((r) => r.contextTokens !== null)
		.sort((a, b) => (b.observedAt ?? "").localeCompare(a.observedAt ?? ""))[0];
	const summary: SessionUsageSummary = {
		...brief,
		inputTokens: sum(rows, (r) => r.inputTokens),
		cacheReadTokens: sum(rows, (r) => r.cacheReadTokens),
		cacheWriteTokens: sum(rows, (r) => r.cacheWrite5mTokens + r.cacheWrite1hTokens),
		outputTokens: sum(rows, (r) => r.outputTokens),
		unpricedTokens: sum(unpriced, billable),
		models,
		updatedAt: rows
			.map((r) => r.updatedAt)
			.sort()
			.at(-1) as string,
	};
	if (latest?.contextTokens != null) summary.contextTokens = latest.contextTokens;
	if (latest?.contextWindow != null) summary.contextWindow = latest.contextWindow;
	const detailRows: SessionUsageRow[] = rows
		.sort((a, b) => billable(b) - billable(a) || a.model.localeCompare(b.model))
		.map((r) => ({
			model: r.model,
			source: r.source,
			inputTokens: r.inputTokens,
			cacheReadTokens: r.cacheReadTokens,
			cacheWrite5mTokens: r.cacheWrite5mTokens,
			cacheWrite1hTokens: r.cacheWrite1hTokens,
			outputTokens: r.outputTokens,
			reasoningTokens: r.reasoningTokens,
			estCostUsd: r.estCostMicroUsd === null ? null : r.estCostMicroUsd / MICRO,
			costLowerBound: r.costLowerBound,
			updatedAt: r.updatedAt,
		}));
	return { v: 1, rows: detailRows, summary };
}

/** Clears a session's rows and receipts (admin route). Returns the number of rows removed. */
export async function resetUsage(sessionId: string): Promise<number> {
	const removed = await withTransaction(async (tx) => {
		const gone: unknown[] = await tx
			.delete(sessionUsage)
			.where(eq(sessionUsage.sessionId, sessionId))
			.returning({ model: sessionUsage.model });
		await tx.delete(sessionUsageRuns).where(eq(sessionUsageRuns.sessionId, sessionId));
		return gone.length;
	});
	bumpUsageAccessVersion();
	return removed;
}
