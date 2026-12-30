import { and, eq, inArray, sql } from "drizzle-orm";
import {
	APPROVAL_WAIT_ID_PREFIX,
	OPEN_APPROVAL_STATUSES,
	approvalWaitId,
} from "../../shared/codex-approvals.js";
import { AGENT_TYPES, SEMANTIC_STATUSES } from "../../shared/constants.js";
import type {
	AgentType,
	HookEventPayload,
	SemanticStatus,
	SemanticStatusUpdate,
	SessionEvent,
} from "../../shared/types.js";
import { LIVE_MANAGED_STATES } from "../../shared/types.js";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import {
	events,
	codexApprovals,
	managedDeliveryReceipts,
	managedSessions,
	sessions,
} from "../db/schema/index.js";
import { withTransaction } from "../db/with-transaction.js";
import {
	incrementForkHookDropped,
	incrementIngestForeignKeyDropped,
	incrementIngestOwnerMismatch,
	incrementIngestReservedToolUseIdDropped,
	incrementIngestUnacknowledgeDropped,
	incrementSessionCreationLimited,
} from "../routes/ingest-counters.js";
import { requestWsRevalidation } from "../ws/revalidation.js";
import { evaluateAlertRules } from "./ai/alert-rule-evaluator.js";
import { TURN_END_EVENT_TYPES, TURN_START_EVENT_TYPES, isValidTurnId } from "./ai/turn-identity.js";
import {
	type ForeignKeyVerdict,
	commitForeignKeyVerdict,
	judgeForeignKeyWrite,
	mayCreateSessionForPendingLaunch,
} from "./authorization.js";
import { resolveObservedSessionCorrelation } from "./correlation-resolver.js";
import {
	type DedupPolicy,
	type DropReason,
	type HookDeliveryContext,
	type InsertPlan,
	type PlannedRow,
	type RecentEventRow,
	computeManagedReceiptKey,
	contentWindowKey,
	planEventInsert,
	recordDrops,
	recordLegacyObserverDelivery,
} from "./event-dedup.js";
import { toSessionEventDtos } from "./event-dto.js";
import {
	type NormalizedEvent,
	normalizeHookEvent,
	normalizeStatusEvents,
} from "./event-normalizer.js";
import { isForkRowEvent } from "./fork-call-row.js";
import {
	type PreparedHookPayload,
	type StorableEvents,
	isStorableEvents,
	prepareHookPayloadForStorage,
	redactEventsForStorage,
	redactShortForStorage,
	redactTextForStorage,
	refuseSessionIdForStorage,
	senderOfPoster,
	storableFromPrepared,
} from "./ingest-redaction.js";
import { getMode } from "./instance-mode.js";
import { associateObservedSession } from "./launch-dispatch.js";
import { generateSessionName } from "./name-generator.js";
import { getCachedProjects } from "./projects/cache.js";
import { resolveProjectIdForCwd } from "./projects/resolver.js";
import { ANON_ORIGIN, dispatchEvent } from "./push/dispatch.js";
import { cancelSettle, classifyPending, flushSettle, noteStop } from "./push/turn-settle.js";
import {
	type Attribution,
	canAcknowledgeOwnedSession,
	fillForUnownedRow,
	isOwnerMismatch,
	ownerForNewSession,
} from "./session-attribution.js";
import {
	noteOverLimitOnce,
	sessionCreationLimitSubject,
	tryConsumeSessionCreation,
} from "./session-creation-limit.js";
import { wellFormedText } from "./storage-text.js";
import { toDbTimestamp } from "./util/db-time.js";

const RECENT_ROWS_FOR_DEDUP = 50;

// The handle a statement runs on: the shared database, or a transaction's `tx`.
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable, same shape as withTransaction's tx
type DbHandle = any;

async function loadRecentRows(
	sessionId: string,
	db: DbHandle = getDb(),
): Promise<RecentEventRow[]> {
	return db
		.select({
			id: events.id,
			eventType: events.eventType,
			category: events.category,
			source: events.source,
			content: events.content,
			providerEventType: events.providerEventType,
			createdAt: events.createdAt,
		})
		.from(events)
		.where(eq(events.sessionId, sessionId))
		.orderBy(sql`${events.id} DESC`)
		.limit(RECENT_ROWS_FOR_DEDUP);
}

// A row read back from `events` (all columns, including dedup_key) — the
// shape `.returning()` and a plain `.select()` both produce.
type StoredEventRow = typeof events.$inferSelect;

// Matches a RETURNING row back to the PlannedRow that produced it, without
// assuming RETURNING order matches insert order (F35 — Postgres doesn't
// guarantee it for multi-row inserts). A non-null dedupKey is unique by
// construction (Decision 2's UNIQUE(session_id, dedup_key)); a null
// dedupKey (content_window) falls back to contentWindowKey, which
// planContentWindow's own `seen` Set already guarantees is unique within
// one incoming batch.
function matchKey(row: {
	dedupKey: string | null;
	eventType: string;
	category: string | null;
	source: string;
	content: string | null;
	providerEventType: string | null;
	rawPayload?: Record<string, unknown>;
}): string {
	return row.dedupKey ? `k:${row.dedupKey}` : `c:${contentWindowKey(row)}`;
}

/**
 * The single write path for a planner InsertPlan (D9/D12): one explicit
 * insert (never a spread of caller/planner objects — F65), then
 * compensating deletes for rows that superseded an existing row, scoped to
 * this session (F82) and limited to rows this call actually stored (bob
 * L1/F47) — a row that lost an ON CONFLICT DO NOTHING race must never
 * trigger the delete it would have earned had it been stored. Returns DTO
 * rows (Decision 16; dedup_key never leaves this function) sorted by id.
 */
/**
 * Rows per statement. Bound parameters per row are 14, so 500 keeps one insert far under SQLite's
 * 32,766-variable limit however many events a batch holds, and the compensating delete's `IN` list
 * under the same bound. There is no cap on the batch itself: more rows are just more chunks.
 */
export const EVENT_WRITE_CHUNK_ROWS = 500;

function chunked<T>(items: T[], size: number = EVENT_WRITE_CHUNK_ROWS): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/**
 * The write path, chunked. A batch that needs more than one statement and was not handed a
 * transaction opens its own, so a failed later chunk never leaves the earlier ones behind; a caller
 * that passes `db` (insertManagedEvents passes its `tx`) owns the transaction.
 */
export async function persistEvents(
	sessionId: string,
	plan: InsertPlan,
	db?: DbHandle,
): Promise<SessionEvent[]> {
	if (db === undefined && plan.retained.length > EVENT_WRITE_CHUNK_ROWS) {
		return withTransaction((tx) => persistEventsOn(tx, sessionId, plan));
	}
	return persistEventsOn(db ?? getDb(), sessionId, plan);
}

async function persistEventsOn(
	db: DbHandle,
	sessionId: string,
	plan: InsertPlan,
): Promise<SessionEvent[]> {
	if (plan.retained.length === 0) {
		recordDrops(plan.drops);
		return [];
	}

	const insertedRows: StoredEventRow[] = [];
	for (const chunk of chunked(plan.retained)) {
		const written: StoredEventRow[] = await db
			.insert(events)
			.values(
				chunk.map((row) => ({
					sessionId,
					eventType: row.eventType,
					category: row.category,
					source: row.source,
					content: row.content,
					isNoise: row.isNoise,
					providerEventType: row.providerEventType,
					toolName: row.toolName,
					toolInput: row.toolInput,
					toolResponse: row.toolResponse,
					rawPayload: row.rawPayload,
					dedupKey: row.dedupKey,
					occurredAt: row.occurredAt ?? null,
				})),
			)
			.onConflictDoNothing()
			.returning();
		insertedRows.push(...written);
	}

	const byMatchKey = new Map<string, PlannedRow>(plan.retained.map((row) => [matchKey(row), row]));
	let stored = insertedRows
		.map((dbRow) => ({ dbRow, planned: byMatchKey.get(matchKey(dbRow)) }))
		.filter(
			(pair): pair is { dbRow: StoredEventRow; planned: PlannedRow } => pair.planned !== undefined,
		);

	// Phase 7 (D2/F48): classify the identity outcome for hook_delivery rows.
	// content_window rows never carry a dedupKey, so this never fires for them.
	const postInsertDrops: Partial<Record<DropReason, number>> = {};
	const bump = (reason: DropReason) => {
		postInsertDrops[reason] = (postInsertDrops[reason] ?? 0) + 1;
	};
	const storedKeys = new Set(
		stored.map(({ dbRow }) => dbRow.dedupKey).filter((key): key is string => key !== null),
	);

	// Whole-delivery drop: the delivery's primary row (rowIndex 0) is what
	// actually distinguishes "the same delivery arrived again" from
	// "genuinely new". If it lost the ON CONFLICT race, any sibling row this
	// call just stored — even one whose own key happened to be free, e.g. an
	// authority-superseded secondary that was since deleted — must not
	// survive: keeping it would resurrect exactly the row an earlier
	// authority delete removed. Compensate it away and count both the
	// primary and every compensated sibling as the same kind of retry.
	if (plan.primaryDedupKey != null && !storedKeys.has(plan.primaryDedupKey)) {
		const kind: DropReason = plan.primaryDedupKey.startsWith("t:")
			? "toolUseRetry"
			: "deliveryRetry";
		// Every planned row of this delivery counts as a retry: the primary's
		// own natural conflict, any sibling that independently conflicted too
		// (a genuine full re-delivery), and any sibling that must now be
		// compensated away (its own key happened to be free, e.g. an
		// authority-superseded row that was since deleted).
		for (let i = 0; i < plan.retained.length; i++) bump(kind);
		for (const ids of chunked(stored.map(({ dbRow }) => dbRow.id))) {
			await db.delete(events).where(and(eq(events.sessionId, sessionId), inArray(events.id, ids)));
		}
		stored = [];
	} else {
		for (const row of plan.retained) {
			if (!row.dedupKey || storedKeys.has(row.dedupKey)) continue;
			bump(row.dedupKey.startsWith("t:") ? "toolUseRetry" : "deliveryRetry");
		}
	}

	const deleteIds = new Set(stored.flatMap(({ planned }) => planned.deletesIfStored));
	for (const ids of chunked(Array.from(deleteIds))) {
		await db.delete(events).where(and(eq(events.sessionId, sessionId), inArray(events.id, ids)));
	}

	recordDrops(plan.drops);
	recordDrops(postInsertDrops);

	return toSessionEventDtos(stored.map(({ dbRow }) => dbRow)).sort((a, b) => a.id - b.id);
}

/**
 * General-purpose entry point (transcript sync, managed-session events,
 * AI-emitted events, and anything else that isn't a raw hook delivery).
 * Always content-windowed — these sources have no delivery-id header to
 * key on.
 */
export async function insertNormalizedEvents(
	sessionId: string,
	normalizedEvents: NormalizedEvent[] | StorableEvents,
	options: {
		sender?: string;
		/**
		 * Runs on the same transaction as the rows, before the commit (a transcript cursor that must
		 * move with the rows it covers). A throw rolls the rows back. Not run when nothing is inserted
		 * (an empty batch): the caller handles that case itself.
		 */
		afterRows?: (tx: DbHandle) => Promise<void>;
	} = {},
): Promise<SessionEvent[]> {
	if (normalizedEvents.length === 0) return [];

	// Redacted before anything is read or opened: a caller that already did it (the legacy
	// observer branch, from a prepared payload) passes the branded value and pays nothing twice.
	const incoming = isStorableEvents(normalizedEvents)
		? normalizedEvents
		: await redactEventsForStorage(options.sender ?? `session:${sessionId}`, normalizedEvents);
	const plan = async (tx?: DbHandle) =>
		planEventInsert({
			policy: { kind: "content_window" },
			recent: await loadRecentRows(sessionId, tx),
			incoming,
			nowIso: new Date().toISOString(),
		});
	const afterRows = options.afterRows;
	if (afterRows) {
		return withTransaction(async (tx) => {
			const stored = await persistEvents(sessionId, await plan(tx), tx);
			await afterRows(tx);
			return stored;
		});
	}
	return persistEvents(sessionId, await plan());
}

/**
 * Hook-ingestion entry point (D9's second entry point). Kept separate from
 * insertNormalizedEvents so its policy can differ: hook deliveries use exact
 * identity (`hook_delivery`), never the content window.
 */
export async function insertHookEvents(
	sessionId: string,
	normalizedEvents: NormalizedEvent[] | StorableEvents,
	policy: DedupPolicy,
): Promise<SessionEvent[]> {
	if (normalizedEvents.length === 0) return [];

	// The hook path passes events built from a prepared payload (branded). Anything else is
	// redacted here, charged to the posting key, so no unredacted event reaches the planner.
	const incoming = isStorableEvents(normalizedEvents)
		? normalizedEvents
		: await redactEventsForStorage(
				policy.kind === "hook_delivery" ? senderOfPoster(policy.ctx) : `session:${sessionId}`,
				normalizedEvents,
			);
	const plan = planEventInsert({
		policy,
		recent: await loadRecentRows(sessionId),
		incoming,
		nowIso: new Date().toISOString(),
	});

	return persistEvents(sessionId, plan);
}

/** What identifies one managed-events delivery: who sent it, its id, and a digest of the raw body text. */
export interface ManagedDeliveryIdentity {
	/** The authenticated supervisor that sent it. */
	senderId: string;
	deliveryId: string;
	bodyDigest: string;
}

export interface ManagedInsertResult {
	events: SessionEvent[];
	/** True when this delivery was already received: nothing was stored. */
	replay: boolean;
}

/**
 * Seams for the one transaction in insertManagedEvents. Production uses the
 * defaults; a test replaces `persist` to force a failure after the receipt is
 * written (the receipt must roll back with it) and `insertReceipt` to run the
 * same scenario without the receipt (proving the receipt is what dedupes).
 */
export interface ManagedInsertDeps {
	persist: (sessionId: string, plan: InsertPlan, tx: DbHandle) => Promise<SessionEvent[]>;
	insertReceipt: (
		tx: DbHandle,
		sessionId: string,
		receiptKey: string,
		createdAt: string,
	) => Promise<boolean>;
	/**
	 * Runs on the same `tx` after the rows are written, before the commit: whatever else must
	 * change with the batch (a managed turn's working state). A throw rolls back the rows and the
	 * receipt together, so the supervisor's retry applies everything. Never reached on a replay.
	 */
	afterRows?: (tx: DbHandle) => Promise<void>;
}

/** Writes the receipt; false when the same delivery already has one (a replay). */
async function insertDeliveryReceipt(
	tx: DbHandle,
	sessionId: string,
	receiptKey: string,
	createdAt: string,
): Promise<boolean> {
	const written: Array<{ id: number }> = await tx
		.insert(managedDeliveryReceipts)
		.values({ sessionId, receiptKey, createdAt })
		.onConflictDoNothing()
		.returning({ id: managedDeliveryReceipts.id });
	return written.length > 0;
}

/**
 * What a managed delivery's content window never drops: turn starts and ends (a prompt sent twice,
 * a turn that ends the same way twice are two occurrences, and a fixed-template prompt like
 * "continue" repeats by design) and Codex's agent message (a repeated "Should I continue?" must
 * still be the newest assistant text the human gate reads). A retry is stopped by the receipt, not
 * by this window. A continued Claude session's own rows (`isForkRowEvent`: a `HeadlessStatus` with the
 * host's marker and a `kind`) are kept by predicate, not by type, so other sessions' repeated
 * `HeadlessStatus` rows still dedupe.
 */
const MANAGED_KEEP_EVENT_TYPES: ReadonlySet<string> = new Set([
	...TURN_START_EVENT_TYPES,
	...TURN_END_EVENT_TYPES,
	"ManagedAgentMessage",
]);

const DEFAULT_MANAGED_INSERT_DEPS: ManagedInsertDeps = {
	persist: persistEvents,
	insertReceipt: insertDeliveryReceipt,
};

/**
 * Managed-session events that arrived with a delivery id. One transaction, every
 * statement on `tx`: the receipt first (a conflict means this delivery was
 * already received, so nothing is stored and a replay is counted once), then the
 * same content-window plan and insert as insertNormalizedEvents. The receipt is
 * written even when the window then drops every row, which is what lets a later
 * replay be recognised after the originals have left the 50-row window; a
 * failure of the insert rolls the receipt back, so a retry still stores the rows.
 */
export async function insertManagedEvents(
	sessionId: string,
	normalizedEvents: NormalizedEvent[],
	delivery: ManagedDeliveryIdentity,
	seams: Partial<ManagedInsertDeps> = {},
): Promise<ManagedInsertResult> {
	if (normalizedEvents.length === 0) return { events: [], replay: false };
	const deps: ManagedInsertDeps = { ...DEFAULT_MANAGED_INSERT_DEPS, ...seams };

	const receiptKey = computeManagedReceiptKey(delivery);
	// A delivery already received is answered before any text is scanned. The receipt insert below
	// stays the authority (two requests can race past this read); this only keeps a retry cheap.
	const known = await getDb()
		.select({ id: managedDeliveryReceipts.id })
		.from(managedDeliveryReceipts)
		.where(
			and(
				eq(managedDeliveryReceipts.sessionId, sessionId),
				eq(managedDeliveryReceipts.receiptKey, receiptKey),
			),
		)
		.limit(1);
	if (known.length > 0) {
		recordDrops({ deliveryRetry: 1 });
		return { events: [], replay: true };
	}
	// Outside the transaction: scanning must not hold SQLite's write lock.
	const storable = await redactEventsForStorage(`s:${delivery.senderId}`, normalizedEvents);
	return withTransaction(async (tx) => {
		const now = new Date();
		const fresh = await deps.insertReceipt(tx, sessionId, receiptKey, toDbTimestamp(now));
		if (!fresh) {
			recordDrops({ deliveryRetry: 1 });
			return { events: [], replay: true };
		}
		const plan = planEventInsert({
			policy: {
				kind: "content_window",
				keepEventTypes: MANAGED_KEEP_EVENT_TYPES,
				keepEvent: isForkRowEvent,
			},
			recent: await loadRecentRows(sessionId, tx),
			incoming: storable,
			nowIso: now.toISOString(),
		});
		const stored = await deps.persist(sessionId, plan, tx);
		await deps.afterRows?.(tx);
		return { events: stored, replay: false };
	});
}

// Detect agent type from the X-Agent-Type header. The payload argument is
// kept for call-site stability; no field on it is currently consulted.
export function detectAgentType(
	headerAgentType: string | undefined,
	_payload: HookEventPayload,
): AgentType {
	if (headerAgentType && (AGENT_TYPES as readonly string[]).includes(headerAgentType)) {
		return headerAgentType as AgentType;
	}

	// No recognized X-Agent-Type header: default to claude_code. Every
	// producer (Claude settings.json, Codex hooks.json, relay, observer)
	// sends the header, so this default is not reached in practice.
	return "claude_code";
}

// ── Permission-wait tracking (Decision 10) ──────────────────────────────
//
// A session blocked on a permission prompt must be visibly distinguishable
// as "waiting" on the dashboard. State lives in sessions.metadata.permissionWait
// as { ids, anon, prevStatus } tracking *outstanding* waits — tool_use_id-keyed
// where available, with an anonymous counter fallback for payloads that omit it.
// See the plan's Decision 10 for the full state model and rationale.

export interface PermissionWaitState {
	ids: string[];
	anon: number;
	prevStatus: SemanticStatus | null;
}

const PERMISSION_WAIT_EVENT_TYPES = new Set([
	"PermissionRequest",
	"PermissionDenied",
	"PostToolUse",
	// A failed permission-gated tool call still resolves the tool call — it
	// must clear its tool_use_id wait exactly like a successful PostToolUse.
	"PostToolUseFailure",
	"UserPromptSubmit",
	"Stop",
	"SessionStart",
	// D21: terminal boundaries that must also clear an outstanding wait.
	"SessionEnd",
	"Interrupt",
]);

// D21: SessionEnd and Interrupt are terminal boundaries too — a session that
// ends or is interrupted while "waiting" must have its waits dropped and
// semanticStatus restored, the same as a fresh prompt or a completed turn.
const BOUNDARY_EVENT_TYPES = new Set([
	"UserPromptSubmit",
	"Stop",
	"SessionStart",
	"SessionEnd",
	"Interrupt",
]);

// ── D21: delivery-order tolerance for async/detached Codex hooks ───────
//
// Codex's command hooks detach their POST (D13), so delivery order to the
// server can interleave with logical turn order. Two bounded rules cover
// this:
//
// 1. Terminal latch: once SessionEnd completes a session, a late event
//    (other than SessionStart/UserPromptSubmit, which are real resumes)
//    within TERMINAL_LATCH_WINDOW_MS is still stored and broadcast, but
//    doesn't reanimate status/endedAt/isWorking.
// 2. Closed turns: a Stop/Interrupt carrying turn_id marks that turn
//    closed; a later PreToolUse for the same turn_id doesn't reopen
//    isWorking.
//
// See the plan's Decision 21 for the full rationale and the exact
// boundary semantics (29.999s latched, 30.000s/30.001s not).
const TERMINAL_LATCH_WINDOW_MS = 30_000;

// Test seam (AGEN-115): runs after an event that changes metadata has read its snapshot and before its
// update, so a test can land a resume in that window.
let sessionEndSnapshotHook: (() => Promise<void>) | null = null;
export function _setSessionEndSnapshotHookForTest(hook: (() => Promise<void>) | null): void {
	sessionEndSnapshotHook = hook;
}
const CLOSED_TURN_ID_LIMIT = 20;

interface EndedByEventState {
	at: string;
}

export interface D21State {
	/** True iff this event arrived within the post-SessionEnd latch window. */
	latched: boolean;
	/** True iff this event's turn_id was already closed by a prior Stop/Interrupt. */
	closedTurn: boolean;
}

function isWithinLatchWindow(endedByEvent: unknown, nowMs: number): boolean {
	if (!endedByEvent || typeof endedByEvent !== "object") return false;
	const at = (endedByEvent as EndedByEventState).at;
	const atMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
	if (!Number.isFinite(atMs)) return false;
	return nowMs - atMs < TERMINAL_LATCH_WINDOW_MS;
}

function computeD21State(
	priorMetadata: Record<string, unknown>,
	payload: HookEventPayload,
	nowMs: number,
): D21State {
	const eventType = payload.hook_event_name;
	// SessionStart/UserPromptSubmit are always real resumes — never latched.
	const latched =
		eventType !== "SessionStart" &&
		eventType !== "UserPromptSubmit" &&
		isWithinLatchWindow(priorMetadata.endedByEvent, nowMs);

	const closedTurnIds = Array.isArray(priorMetadata.closedTurnIds)
		? (priorMetadata.closedTurnIds as unknown[]).filter(
				(id): id is string => typeof id === "string",
			)
		: [];
	const closedTurn = Boolean(payload.turn_id) && closedTurnIds.includes(payload.turn_id as string);

	return { latched, closedTurn };
}

/**
 * Merge this event's D21 metadata effects (endedByEvent / closedTurnIds) into
 * `priorMetadata`. Returns null when nothing changed, so the caller can skip
 * writing the metadata column.
 */
function computeD21MetadataUpdate(
	priorMetadata: Record<string, unknown>,
	payload: HookEventPayload,
	now: string,
): Record<string, unknown> | null {
	const eventType = payload.hook_event_name;
	let changed = false;
	const next = { ...priorMetadata };

	if (eventType === "SessionEnd") {
		next.endedByEvent = { at: now } satisfies EndedByEventState;
		changed = true;
	}

	if ((eventType === "Stop" || eventType === "Interrupt") && payload.turn_id) {
		const priorIds = Array.isArray(priorMetadata.closedTurnIds)
			? (priorMetadata.closedTurnIds as unknown[]).filter(
					(id): id is string => typeof id === "string",
				)
			: [];
		const ids = priorIds.filter((id) => id !== payload.turn_id);
		ids.push(payload.turn_id);
		next.closedTurnIds = ids.slice(-CLOSED_TURN_ID_LIMIT);
		changed = true;
	}

	return changed ? next : null;
}

// Per-session FIFO queue, local to this helper. Production hook processing
// is already serialized per session by ingest.ts's enqueueSessionTask before
// processHookEvent is ever called, so this is a defensive second layer —
// but it is load-bearing for direct concurrent callers (e.g. tests proving
// the merge-preservation property via Promise.all): bun-sqlite's manual
// BEGIN/COMMIT in withTransaction() throws "cannot start a transaction
// within a transaction" if two calls overlap on the same connection. Queuing
// per sessionId here avoids that crash without weakening the late
// read-modify-write semantics — each queued call still re-reads fresh state.
//
// Known accepted limitation: this queue is per-process, in-memory only. It
// provides no cross-process protection — irrelevant today under the
// single-replica deployment constraint (CLAUDE.md), but relevant the moment
// that constraint is lifted (e.g. multi-replica Postgres). At that point,
// real transaction-level interleaving across processes becomes reachable
// and needs its own dedicated coverage; the Promise.all test in
// event-processor.test.ts only proves the merge logic under this in-process
// serialization, not true cross-connection concurrency.
const permissionWaitQueues = new Map<string, Promise<void>>();

function enqueuePermissionWaitTask(sessionId: string, task: () => Promise<void>): Promise<void> {
	const prior = permissionWaitQueues.get(sessionId) ?? Promise.resolve();
	const result = prior.then(task, task);
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	permissionWaitQueues.set(sessionId, settled);
	settled.then(() => {
		if (permissionWaitQueues.get(sessionId) === settled) {
			permissionWaitQueues.delete(sessionId);
		}
	});
	return result;
}

/**
 * The most permission-wait ids kept per session. Every stats poll reads this
 * metadata, and a hook stream can open requests without ever closing them.
 */
const MAX_PERMISSION_WAIT_IDS = 256;

/**
 * Keeps the newest ids and counts the rest as anonymous, so the session still
 * reads as waiting for as many requests as were opened. (An id that was folded
 * can no longer be cleared by name: answering an id that isn't stored subtracts
 * from the anonymous count instead.)
 */
function foldOldestIdsIntoAnon(wait: PermissionWaitState): void {
	const overflow = wait.ids.length - MAX_PERMISSION_WAIT_IDS;
	if (overflow <= 0) return;
	// An approval id is never folded: an anonymous count is drained by any
	// unmatched clear, and a request the server holds must not be hidden that way.
	let toFold = overflow;
	const kept: string[] = [];
	for (const id of wait.ids) {
		if (toFold > 0 && !isApprovalWaitId(id)) {
			toFold--;
			wait.anon++;
		} else {
			kept.push(id);
		}
	}
	wait.ids = kept;
}

/** A takeover fork: the takeover wrote `forkedFromSessionId` into its metadata, and no hook can (it is server-owned). */
function isForkRow(row: { metadata?: unknown }): boolean {
	const metadata = row.metadata;
	return (
		!!metadata &&
		typeof metadata === "object" &&
		typeof (metadata as Record<string, unknown>).forkedFromSessionId === "string"
	);
}

function isApprovalWaitId(id: unknown): id is string {
	return typeof id === "string" && id.startsWith(APPROVAL_WAIT_ID_PREFIX);
}

function hasApprovalWaitIds(ids: unknown): boolean {
	return Array.isArray(ids) && ids.some(isApprovalWaitId);
}

/**
 * The one push for a session's wait opening (the 0-to-1 transition): fire and forget, after the
 * transaction that opened it committed. Shared by a hook's PermissionRequest and by a Codex
 * approval, so the push is announced from one place.
 */
function announcePermissionWait(sessionId: string, pushOrigin?: string): void {
	// The permission push takes over from any "Your turn" still settling.
	cancelSettle(sessionId);
	void dispatchEvent({ type: "permission_wait", sessionId, pending: 1 }, pushOrigin);
}

/**
 * What an accepted, committed hook event does to the session's "Your turn" candidate (the D-N4 table). Runs
 * only for a delivery that stored its row, so a redelivery does nothing, and never for a latched event.
 * `PermissionRequest` and a Codex approval cancel in `announcePermissionWait`; `SessionEnd` flushes in the
 * caller, which knows whether it was fenced.
 */
function applyHookSettleEffects(args: {
	sessionId: string;
	eventType: string;
	agentType: AgentType;
	payload: HookEventPayload;
	d21: D21State;
	stopAt: string;
	stored: readonly SessionEvent[];
	pushOrigin: string;
}): void {
	const { sessionId, eventType, d21, pushOrigin } = args;
	switch (eventType) {
		case "Stop": {
			const turnKey = hookTurnKey(args);
			noteStop(sessionId, {
				stopAt: args.stopAt,
				turnKey,
				pending: classifyPending(args.payload),
				origin: pushOrigin,
			});
			void dispatchEvent({ type: "turn_ended", sessionId, turnKey }, pushOrigin);
			return;
		}
		case "UserPromptSubmit":
		case "SessionStart":
		case "Interrupt":
			cancelSettle(sessionId);
			return;
		case "PreToolUse":
			// A tool event of a turn already closed is a late delivery, not new work.
			if (!d21.closedTurn) cancelSettle(sessionId);
			return;
	}
}

/**
 * The identity of one Stop: Codex's own turn id, else the stored row's id. Another agent's `turn_id` is ignored,
 * since any ingest key can plant one and two finishes would then share an identity.
 */
function hookTurnKey(args: {
	agentType: AgentType;
	payload: HookEventPayload;
	stopAt: string;
	stored: readonly SessionEvent[];
}): string {
	const turnId = args.payload.turn_id;
	if (args.agentType === "codex_cli" && isValidTurnId(turnId)) return turnId;
	const row = args.stored.find((e) => e.eventType === "Stop");
	return row ? `e${row.id}` : `t${args.stopAt}`;
}

/**
 * Apply the Decision 10 permission-wait state transition for one hook event.
 *
 * Invoked unconditionally for every permission-relevant event type
 * (PermissionRequest plus all clear-capable events). Does a late
 * read-modify-write inside withTransaction — re-reads the session row
 * immediately before writing so concurrent hooks can't resurrect stale
 * state or drop unrelated metadata keys. No-ops (reads, writes nothing)
 * when the event type isn't permission-relevant or no wait exists to touch.
 *
 * D21: `d21` is the same { latched, closedTurn } computed by the caller for
 * this event. A PermissionRequest inside the terminal latch or on an
 * already-closed turn opens no wait — the event is still stored/broadcast
 * by the caller, but metadata.permissionWait and semanticStatus are left
 * untouched. Clear-capable events (including the boundary events, now
 * SessionEnd/Interrupt too) always run their clear logic regardless of d21,
 * since clearing is idempotent and is exactly what restores state when a
 * terminal boundary lands while a wait is outstanding.
 *
 * `d21` defaults to the no-op state ({latched:false, closedTurn:false}) —
 * existing direct callers that predate D21 (tests exercising the base
 * permission-wait machinery in isolation) are unaffected.
 */
export async function applyPermissionWaitTransition(
	sessionId: string,
	event: HookEventPayload,
	d21: D21State = { latched: false, closedTurn: false },
	pushOrigin?: string,
): Promise<void> {
	const eventType = event.hook_event_name;
	if (!PERMISSION_WAIT_EVENT_TYPES.has(eventType)) return;

	let waitOpened = false;
	await enqueuePermissionWaitTask(sessionId, () =>
		withTransaction(async (tx) => {
			const [row] = await tx
				.select({ metadata: sessions.metadata, semanticStatus: sessions.semanticStatus })
				.from(sessions)
				.where(eq(sessions.sessionId, sessionId))
				.limit(1);
			if (!row) return;

			const metadata = { ...(row.metadata ?? {}) } as Record<string, unknown>;
			const currentWait = metadata.permissionWait as PermissionWaitState | undefined;
			const currentStatus = row.semanticStatus as SemanticStatus | null;

			if (eventType === "PermissionRequest") {
				// An approval wait is opened only by the server (applyApprovalWait).
				if (isApprovalWaitId(event.tool_use_id)) return;
				// D21: a request that arrives inside the terminal latch, or whose
				// turn was already closed by a prior Stop/Interrupt, opens no
				// wait — the event is still stored/broadcast by the caller.
				if (d21.latched || d21.closedTurn) return;

				const pendingBefore = currentWait ? currentWait.ids.length + currentWait.anon : 0;
				const next: PermissionWaitState = currentWait
					? {
							ids: [...currentWait.ids],
							anon: currentWait.anon,
							prevStatus: currentWait.prevStatus,
						}
					: { ids: [], anon: 0, prevStatus: null };

				// 0→1 transition is the only point prevStatus is captured — a
				// second nested PermissionRequest must never overwrite it with
				// "waiting" itself.
				if (pendingBefore === 0) {
					next.prevStatus = currentStatus;
					waitOpened = true;
				}

				if (event.tool_use_id) {
					if (!next.ids.includes(event.tool_use_id)) next.ids.push(event.tool_use_id);
				} else {
					next.anon += 1;
				}
				foldOldestIdsIntoAnon(next);

				metadata.permissionWait = next;
				await tx
					.update(sessions)
					.set({ metadata, semanticStatus: "waiting" })
					.where(eq(sessions.sessionId, sessionId));
				return;
			}

			// Clear-capable events: no-op if there's nothing pending.
			if (!currentWait) return;

			const next: PermissionWaitState = {
				ids: [...currentWait.ids],
				anon: currentWait.anon,
				prevStatus: currentWait.prevStatus,
			};
			let changed = false;

			if (BOUNDARY_EVENT_TYPES.has(eventType)) {
				// Boundary events clear every outstanding wait a hook can have opened --
				// a new prompt, a completed turn, or a process (re)start means nothing
				// of theirs can still be outstanding. A Codex approval the server holds
				// is not theirs: only its own row closing removes it, so a forged Stop
				// or UserPromptSubmit can't hide a live request.
				const heldApprovalIds = next.ids.filter(isApprovalWaitId);
				if (next.ids.length > heldApprovalIds.length || next.anon > 0) {
					next.ids = heldApprovalIds;
					next.anon = 0;
					changed = true;
				}
			} else {
				// PermissionDenied / PostToolUse / PostToolUseFailure: only a
				// matching entry clears.
				const toolUseId = event.tool_use_id;
				if (isApprovalWaitId(toolUseId)) {
					// Never from a hook (processHookEvent drops these first; this is the second line).
				} else if (toolUseId && next.ids.includes(toolUseId)) {
					next.ids = next.ids.filter((id) => id !== toolUseId);
					changed = true;
				} else if (next.anon > 0) {
					// No id, or an id that isn't stored: it may be one folded into the
					// anonymous count past the id cap, which can only be answered by
					// subtracting from the count.
					next.anon -= 1;
					changed = true;
				}
				// Otherwise: nothing outstanding that this could answer — no-op.
			}

			if (!changed) return;
			await writeWaitAfterClear(tx, sessionId, metadata, next);
		}),
	);
	// Once, on the 0->1 transition, and only after the transaction committed.
	if (waitOpened) announcePermissionWait(sessionId, pushOrigin);
}

/**
 * Writes the wait after an id or count was removed from it: with nothing left,
 * the wait is cleared and the status the wait displaced is restored; otherwise
 * the shorter wait is stored.
 */
async function writeWaitAfterClear(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
	tx: any,
	sessionId: string,
	metadata: Record<string, unknown>,
	next: PermissionWaitState,
): Promise<void> {
	const pendingAfter = next.ids.length + next.anon;
	if (pendingAfter === 0) {
		const { permissionWait: _clearedWait, ...restMetadata } = metadata;

		// Metadata clear is unconditional — the resolved wait is always
		// removed, regardless of whether the status restore below fires.
		await tx
			.update(sessions)
			.set({ metadata: restMetadata })
			.where(eq(sessions.sessionId, sessionId));

		// Owned-status guard, made atomic (codex r2 finding): gating on
		// `currentStatus` (read once, early in this transaction) is not
		// safe — processStatusUpdate writes semanticStatus in its own
		// background task, outside this helper's transaction/queue, and
		// can land between our read and this write. Predicating the WHERE
		// clause on semanticStatus itself re-checks the live value at the
		// moment this UPDATE actually executes (SQLite: fully serialized
		// by withTransaction anyway; Postgres: the row lock this UPDATE
		// takes forces it to see any write that already committed, and
		// blocks-then-re-evaluates against one that's mid-flight), so a
		// fresher agent-reported status can never be clobbered by the
		// stale prevStatus.
		await tx
			.update(sessions)
			.set({ semanticStatus: next.prevStatus })
			.where(and(eq(sessions.sessionId, sessionId), eq(sessions.semanticStatus, "waiting")));
	} else {
		metadata.permissionWait = next;
		await tx.update(sessions).set({ metadata }).where(eq(sessions.sessionId, sessionId));
	}
}

/**
 * The server's own permission waits, one per Codex approval row (the id is
 * `approval:<row id>`). This is the only way to touch those ids: a hook can't
 * open one (processHookEvent drops the id), can't clear one (a boundary event
 * keeps them, an unmatched clear never reaches them) and can't fold one into
 * the anonymous count.
 *
 * `open` is the 0-to-1 transition of a PermissionRequest: it captures the
 * status the wait displaces, sets semanticStatus to waiting and pushes once.
 * `close` removes the id if it is there (and nothing else: it never decrements
 * the anonymous count) and restores the displaced status when nothing is left.
 */
export async function applyApprovalWait(
	sessionId: string,
	approvalId: string,
	op: "open" | "close",
): Promise<void> {
	const waitId = approvalWaitId(approvalId);
	let waitOpened = false;
	await enqueuePermissionWaitTask(sessionId, () =>
		withTransaction(async (tx) => {
			const [row] = await tx
				.select({
					metadata: sessions.metadata,
					semanticStatus: sessions.semanticStatus,
					status: sessions.status,
				})
				.from(sessions)
				.where(eq(sessions.sessionId, sessionId))
				.limit(1);
			if (!row) return;
			const metadata = { ...(row.metadata ?? {}) } as Record<string, unknown>;
			const currentWait = metadata.permissionWait as PermissionWaitState | undefined;

			if (op === "open") {
				const next: PermissionWaitState = currentWait
					? {
							ids: [...currentWait.ids],
							anon: currentWait.anon,
							prevStatus: currentWait.prevStatus,
						}
					: { ids: [], anon: 0, prevStatus: null };
				if (next.ids.includes(waitId)) return;
				if (next.ids.length + next.anon === 0) {
					next.prevStatus = row.semanticStatus as SemanticStatus | null;
					waitOpened = true;
				}
				next.ids.push(waitId);
				foldOldestIdsIntoAnon(next);
				metadata.permissionWait = next;
				await tx
					.update(sessions)
					.set({ metadata, semanticStatus: "waiting" })
					.where(eq(sessions.sessionId, sessionId));
				// The sweep can complete a session whose host went quiet before this approval arrived; the card
				// is answerable, so the session reads WAITING again (AGEN-94). Only a sweep-completed session
				// (no endedByEvent: the sweep never writes it): a hook's SessionEnd, a failed or archived
				// session and a host that reported the end stay ended.
				if (row.status === "completed" && !metadata.endedByEvent)
					await reopenSweptSession(tx, sessionId);
				return;
			}

			if (!currentWait || !currentWait.ids.includes(waitId)) return;
			await writeWaitAfterClear(tx, sessionId, metadata, {
				ids: currentWait.ids.filter((id) => id !== waitId),
				anon: currentWait.anon,
				prevStatus: currentWait.prevStatus,
			});
		}),
	);
	// Once, on the 0->1 transition, and only after the transaction committed.
	if (waitOpened) announcePermissionWait(sessionId);
}

/** One guarded write: a completed, unarchived session whose managed process is still live goes back to active. */
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
async function reopenSweptSession(tx: any, sessionId: string) {
	await tx
		.update(sessions)
		.set({ status: "active", endedAt: null })
		.where(
			and(
				eq(sessions.sessionId, sessionId),
				eq(sessions.status, "completed"),
				eq(sessions.isArchived, false),
				sql`EXISTS (SELECT 1 FROM ${managedSessions} WHERE ${managedSessions.sessionId} = ${sessions.sessionId} AND ${inArray(managedSessions.managedState, [...LIVE_MANAGED_STATES])})`,
			),
		);
}

/** An approval row that can still be answered, read inside the caller's transaction. */
// biome-ignore lint/suspicious/noExplicitAny: dialect-portable handle, same shape as withTransaction's tx
async function hasOpenApprovalRow(tx: any, sessionId: string): Promise<boolean> {
	const rows = await tx
		.select({ id: codexApprovals.id })
		.from(codexApprovals)
		.where(
			and(
				eq(codexApprovals.sessionId, sessionId),
				inArray(codexApprovals.status, [...OPEN_APPROVAL_STATUSES]),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** What a reconcile pass changed for one session. */
export interface ApprovalWaitReconcile {
	removedStale: number;
	added: number;
}

/**
 * Brings one session's stored approval ids in line with the approval rows that
 * are open (`openApprovalIds`), for the sweep. An `approval:` id with no open
 * row is removed (a crash between a row closing and its transition). An open
 * row whose id is absent is added WITHOUT a push and WITHOUT touching
 * prevStatus or semanticStatus: the operational state already reads the wait
 * from metadata, and a reconcile must not announce or re-capture anything.
 * Reads first and writes nothing when the two already agree.
 */
export async function reconcileApprovalWait(
	sessionId: string,
	openApprovalIds: readonly string[],
): Promise<ApprovalWaitReconcile> {
	const result: ApprovalWaitReconcile = { removedStale: 0, added: 0 };
	const wanted = new Set(openApprovalIds.map(approvalWaitId));
	await enqueuePermissionWaitTask(sessionId, () =>
		withTransaction(async (tx) => {
			const [row] = await tx
				.select({ metadata: sessions.metadata })
				.from(sessions)
				.where(eq(sessions.sessionId, sessionId))
				.limit(1);
			if (!row) return;
			const metadata = { ...(row.metadata ?? {}) } as Record<string, unknown>;
			const currentWait = metadata.permissionWait as PermissionWaitState | undefined;
			const ids = currentWait?.ids ?? [];
			const stale = ids.filter((id) => isApprovalWaitId(id) && !wanted.has(id));
			const missing = [...wanted].filter((id) => !ids.includes(id));
			if (stale.length === 0 && missing.length === 0) return;

			const next: PermissionWaitState = {
				ids: ids.filter((id) => !stale.includes(id)),
				anon: currentWait?.anon ?? 0,
				prevStatus: currentWait?.prevStatus ?? null,
			};
			next.ids.push(...missing);
			result.removedStale = stale.length;
			result.added = missing.length;
			if (stale.length > 0 && missing.length === 0) {
				await writeWaitAfterClear(tx, sessionId, metadata, next);
				return;
			}
			metadata.permissionWait = next;
			await tx.update(sessions).set({ metadata }).where(eq(sessions.sessionId, sessionId));
		}),
	);
	return result;
}

/**
 * Who an ingest-made push counts against: the key's owner, else the key. A poster with no key context
 * (a supervisor report, auth disabled) shares one anonymous origin, so together they can't fill the
 * headroom reserved for events that need the person.
 */
function pushOriginOf(attribution: Attribution): string {
	if (attribution.ownerUserId) return `owner:${attribution.ownerUserId}`;
	if (attribution.ingestKeyId) return `key:${attribution.ingestKeyId}`;
	return ANON_ORIGIN;
}

// The session row shape returned by processHookEvent.
// Using typeof-based inference keeps this in sync with the drizzle schema
// without duplicating field lists.
type SessionRow = typeof import("../db/schema/index.js").sessions.$inferSelect;

// Test-only seam (see the call site in processHookEvent): a hook a test can
// set to deterministically land a competing session-row insert between the
// existence check and this call's own insert, reproducing the creation-race
// loser path on demand. Never consulted for correctness — unset (null) in
// production.
let _preInsertRaceHookForTest: ((sessionId: string) => Promise<void>) | null = null;
export function _setPreInsertRaceHookForTest(
	hook: ((sessionId: string) => Promise<void>) | null,
): void {
	_preInsertRaceHookForTest = hook;
}

// Default ctx when a caller omits it (existing tests, and any producer that
// predates Phase 7): anonymous key, no delivery id, native origin. Hook
// deliveries still use exact identity under this default — only rows that
// carry a tool_use_id or arrive with a real delivery id get a durable key;
// everything else is unkeyed and always stored (fail-open, D3).
const DEFAULT_HOOK_DELIVERY_CTX: HookDeliveryContext = {
	keyId: "anonymous",
	deliveryId: null,
	origin: "native",
};

/**
 * Team mode only: has this poster (its key's owner, else the key) used up its
 * session-creation allowance for the minute? Counts the drop on /health and
 * logs it once per window. Solo is never limited, and the mode is read only
 * once the allowance is spent.
 */
async function isOverCreationLimit(attribution: Attribution): Promise<boolean> {
	const subject = sessionCreationLimitSubject(attribution);
	if (subject === null || tryConsumeSessionCreation(subject)) return false;
	if ((await getMode()) !== "team") return false;
	incrementSessionCreationLimited();
	if (noteOverLimitOnce(subject)) {
		console.warn(
			JSON.stringify({
				kind: "session_creation_limited",
				level: "warn",
				keyId: attribution.ingestKeyId,
				ownerUserId: attribution.ownerUserId,
				message:
					"New sessions from this poster are being dropped: over the per-minute creation limit.",
			}),
		);
	}
	return true;
}

/** The hook rule's verdict, committed straight away: for a write that is applied as soon as it is admitted. */
async function admitForeignKeyWrite(
	session: Parameters<typeof judgeForeignKeyWrite>[0],
	attribution: Attribution,
): Promise<boolean> {
	return commitForeignKeyVerdict(
		session.sessionId,
		await judgeForeignKeyWrite(session, attribution),
	);
}

/**
 * Process an incoming hook event.
 *
 * Returns { sessionId, isNew, session, events } so callers (ingest route)
 * can broadcast the upserted session row and the actually-stored event
 * rows — with real ids, exactly the rows this call persisted — without a
 * second DB round-trip (Phase 6).
 *
 * `ctx` carries the Phase 7 identity inputs (keyId, delivery id, origin).
 * A legacy-observer-shaped delivery — codex_cli, origin "native" (no
 * X-AgentPulse-Origin header), no transcript_path — is the one hook shape
 * that still goes through the content window (mozart D14): it's the only
 * producer that predates the delivery-id/origin headers, so it has no
 * exact identity to key on, and it's counted via recordLegacyObserverDelivery
 * so operators can see hosts that need a supervisor upgrade.
 */
export async function processHookEvent(
	payload: HookEventPayload,
	agentType: AgentType,
	ctx: HookDeliveryContext = DEFAULT_HOOK_DELIVERY_CTX,
): Promise<{
	sessionId: string;
	isNew: boolean;
	/** Null only when the event was dropped (UserAcknowledge for an unknown session). */
	session: SessionRow | null;
	events: SessionEvent[];
}> {
	const sessionId = payload.session_id;
	const eventType = payload.hook_event_name;
	const now = new Date().toISOString();
	const attribution: Attribution = ctx.attribution ?? { ownerUserId: null, ingestKeyId: null };
	const pushOrigin = pushOriginOf(attribution);

	// AGEN (security): "mark as unseen" is never hook-reachable, unlike
	// UserAcknowledge. This is not an ownership question -- every
	// UserUnacknowledge hook delivery is dropped before it touches the
	// database, known session or not, owner match or not. Without this, the
	// event falls into the generic path below, which sets status:"active"
	// and clears endedAt -- any ingest key could reanimate a failed
	// session and hide its ERROR state. The dashboard's own DELETE
	// /sessions/:id/acknowledge route (unacknowledgeSession in
	// session-tracker.ts) is the only legitimate way to clear an
	// acknowledgement; it does not go through this hook path.
	if (eventType === "UserUnacknowledge") {
		incrementIngestUnacknowledgeDropped();
		return { sessionId, isNew: false, session: null, events: [] };
	}

	// A `tool_use_id` in the namespace the server keeps for Codex approvals
	// (`approval:`) is dropped before anything is read or stored. Such a wait is
	// opened and closed only by the approval service; a hook that could name one
	// could clear a live request or imitate one. Still 200 for the sender (the hook
	// route's contract) and no statement, so the hook path's budget is unchanged.
	if (isApprovalWaitId(payload.tool_use_id)) {
		incrementIngestReservedToolUseIdDropped();
		console.warn(JSON.stringify({ kind: "ingest_reserved_tool_use_id", level: "warn" }));
		return { sessionId, isNew: false, session: null, events: [] };
	}

	// A session id that is itself a secret creates nothing: the row is keyed by the id, so storing
	// the row would store the secret. Still 200 for the sender; counted on /health.
	if (refuseSessionIdForStorage(sessionId)) {
		return { sessionId: "[refused]", isNew: false, session: null, events: [] };
	}

	// Check if session exists
	const existing = await getDb()
		.select()
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);

	// A takeover fork's timeline comes only from the stream its supervisor reports (AGEN-117 T18). A hook post
	// for it is dropped before anything else is read or stored: still 200, counted on /health, no statement.
	// Read from the row already loaded.
	if (existing[0] && isForkRow(existing[0])) {
		incrementForkHookDropped();
		return { sessionId, isNew: false, session: null, events: [] };
	}

	// Whether this row existed before this call touched anything. Distinct
	// from `isNew` below, which also flips to false when this call's own
	// insert loses a creation race — the owner-fill exception applies to
	// that race-loser case specifically, never to a row that was already
	// here when this call started.
	const existedBeforeThisCall = existing.length > 0;
	let isNew = !existedBeforeThisCall;
	let priorRow: (typeof existing)[number] | undefined = existing[0];
	let isRaceLoser = false;

	// Team mode: an event for an owned session from a key that isn't the
	// owner's (nor the session's own recorded key) is dropped before anything
	// is stored — it could otherwise reanimate a failed session, clear the
	// owner's WAITING, or open or clear a permission wait. 200 all the same
	// (the hook route's contract), counted on /health. The check is free for
	// the owner's own keys; only a foreign-looking key costs the mode lookup.
	let keyVerdict: ForeignKeyVerdict | null = null;
	if (priorRow) {
		keyVerdict = await judgeForeignKeyWrite(priorRow, attribution);
		if (keyVerdict.drop) {
			incrementIngestForeignKeyDropped();
			return { sessionId, isNew: false, session: null, events: [] };
		}
	}

	// Synthetic acknowledgement (e.g. a relay-side transcript watcher saw a
	// successful /copy): it records that the user looked at the latest result
	// and nothing else. It never creates a session (an ack for an unknown or
	// deleted session is dropped — `session: null`, nothing stored), never
	// flips isWorking, never touches lifecycle status/endedAt (so it cannot
	// reanimate a completed session and is independent of the working/waiting latch),
	// never clears a permission wait (it is not in PERMISSION_WAIT_EVENT_TYPES)
	// and does not move lastAgentTurnCompletedAt or lastActivityAt — a
	// replaying sender must not be able to keep a dead session alive and
	// suppress the no-activity alert by repeatedly "acknowledging" it. The
	// stamp is server receive time so it compares with the Stop-side stamp
	// (hooks and acks travel the same per-session FIFO, so arrival order is
	// event order); the client-side `acknowledged_at` stays in the stored
	// event payload.
	if (eventType === "UserAcknowledge") {
		if (isNew) return { sessionId, isNew: false, session: null, events: [] };
		// Ownership guard (AGEN): a stranger's key (or a lagging relay) must
		// not clear another user's WAITING/ERROR state, and — unlike the
		// creation-race fill path's isOwnerMismatch check — an ownerless key
		// (no caller context, or a service key) is never let in just because
		// its own side is null: only a session with no owner accepts any
		// caller. A rejected ack is a silent no-op, same shape as the
		// unknown-session case — never an error, since the hook route is
		// always-200 — but it does bump the owner-mismatch counter so a
		// stranger repeatedly probing an owned session is observable.
		if (
			!canAcknowledgeOwnedSession({ ownerUserId: existing[0]?.ownerUserId ?? null }, attribution)
		) {
			incrementIngestOwnerMismatch();
			return { sessionId, isNew: false, session: null, events: [] };
		}
		// Before the session write: the redacted copy is built after the cheap refusals above and
		// before anything is changed.
		const preparedAck = await prepareHookPayloadForStorage(payload, ctx);
		if ("refused" in preparedAck) return { sessionId, isNew: false, session: null, events: [] };
		const ackUpdates: Record<string, unknown> = { lastUserAcknowledgedAt: now };
		await getDb().update(sessions).set(ackUpdates).where(eq(sessions.sessionId, sessionId));
		const storedEvents = await insertHookEvents(
			sessionId,
			storableFromPrepared(preparedAck, normalizeHookEvent(preparedAck.payload, agentType)),
			{
				kind: "hook_delivery",
				ctx,
				rawPayload: payload,
			},
		);
		if (storedEvents.length > 0) cancelSettle(sessionId);
		const [ackSession] = await getDb()
			.select()
			.from(sessions)
			.where(eq(sessions.sessionId, sessionId))
			.limit(1);
		return { sessionId, isNew: false, session: ackSession ?? null, events: storedEvents };
	}

	// Past every refusal that leaves the row untouched (an acknowledgement is
	// refused above for any ownerless key): the event will be applied, so a
	// service key that was accepted only on condition of being recorded is
	// recorded now. Of two service keys racing for the same session, one wins
	// and the other is dropped here.
	if (priorRow && keyVerdict && !(await commitForeignKeyVerdict(sessionId, keyVerdict))) {
		incrementIngestForeignKeyDropped();
		return { sessionId, isNew: false, session: null, events: [] };
	}

	if (isNew) {
		// A real key may only create so many sessions a minute; over the limit
		// the creation is dropped (200, counted) before any statement is spent.
		if (await isOverCreationLimit(attribution)) {
			return { sessionId, isNew: false, session: null, events: [] };
		}

		// Extra read-only queries, only on a brand-new session — does a
		// pending launch correlate to this session id? If so its requester
		// wins the owner slot regardless of which path (hook or supervisor
		// report) creates the row first. Read-only: the actual launch
		// attach/running-transition still happens later via
		// associateObservedSession, unchanged. Not "one extra select": when
		// no pending launch matches, resolveObservedSessionCorrelation stops
		// after its own single lookup; when one does match, it goes on to
		// check for a conflicting managed row and a conflicting pre-existing
		// session (the squat guard, AGEN-65) — up to 3 selects total on this
		// path. See ingest-latency.test.ts's pinned statement counts for the
		// exact measured numbers on both dialects.
		const correlation = await resolveObservedSessionCorrelation(sessionId);
		// The new row will record the posting key as its ingest key (write access
		// for the session's life), so in team mode only the requester's keys, the
		// target host owner's keys and service keys may start it; any other key's
		// first event creates nothing.
		if (
			correlation &&
			!(await mayCreateSessionForPendingLaunch(correlation.launchRequest, attribution))
		) {
			incrementIngestForeignKeyDropped();
			return { sessionId, isNew: false, session: null, events: [] };
		}
		const owner = ownerForNewSession({
			launchRequesterUserId: correlation?.launchRequest.requestedByUserId ?? null,
			attribution,
		});

		// Test-only seam: lets a test deterministically land a competing
		// insert for this exact session id between our existence check above
		// and our insert below, reproducing the race-loser path on demand
		// instead of hoping real concurrency lands the same way. A no-op in
		// production (the hook is unset).
		if (_preInsertRaceHookForTest) {
			await _preInsertRaceHookForTest(sessionId);
		}

		// onConflictDoNothing + re-read (not a plain insert): two different
		// creation paths (this hook path and managed-session-state.ts's
		// supervisor path) can race to create the same session id. Without
		// this, the loser throws a unique-constraint error and the event is
		// lost; with it, the loser's insert is silently a no-op and it falls
		// through to the race-loser reconciliation below using the winner's
		// row. `session_id` remains the only session identity (cwd, project,
		// display name and agent type never participate).
		const inserted = await getDb()
			.insert(sessions)
			.values({
				sessionId,
				displayName: generateSessionName(),
				agentType,
				status: "active",
				cwd: payload.cwd ? wellFormedText(payload.cwd) : null,
				transcriptPath: payload.transcript_path ? wellFormedText(payload.transcript_path) : null,
				model: payload.model ? redactShortForStorage(payload.model) : null,
				startedAt: now,
				lastActivityAt: now,
				metadata: {},
				ownerUserId: owner.ownerUserId,
				ingestKeyId: owner.ingestKeyId,
				reportedHost: ctx.reportedHost ? redactShortForStorage(ctx.reportedHost, 128) : null,
			})
			.onConflictDoNothing({ target: sessions.sessionId })
			.returning();

		if (inserted.length === 0) {
			isNew = false;
			isRaceLoser = true;
			const [row] = await getDb()
				.select()
				.from(sessions)
				.where(eq(sessions.sessionId, sessionId))
				.limit(1);
			priorRow = row;
			// The row that won the race may be a takeover fork settled a moment ago (AGEN-117 P5-B6): re-checked
			// here, since the drop above read the row before it existed.
			if (priorRow && isForkRow(priorRow)) {
				incrementForkHookDropped();
				return { sessionId, isNew: false, session: null, events: [] };
			}
			if (priorRow && !(await admitForeignKeyWrite(priorRow, attribution))) {
				incrementIngestForeignKeyDropped();
				return { sessionId, isNew: false, session: null, events: [] };
			}
		} else {
			priorRow = undefined;
		}
	}

	if (priorRow && isRaceLoser) {
		// The one exception to "owner is decided only at creation": this
		// call's own insert lost the creation race in this same call, to
		// another request creating the same session id. It may fill the
		// winner's row, but only if both owner columns are still null —
		// guarded in SQL, not just in memory, so a second concurrent filler
		// (e.g. a third racer, or the supervisor path's own creation write)
		// can't double-apply.
		const fill = fillForUnownedRow(priorRow, attribution);
		if (fill) {
			const filled = await getDb()
				.update(sessions)
				.set(fill)
				.where(
					and(
						eq(sessions.sessionId, sessionId),
						sql`${sessions.ownerUserId} IS NULL AND ${sessions.ingestKeyId} IS NULL`,
					),
				)
				.returning({ id: sessions.id });
			// Only the creation-race loser's first fill reaches here (once per
			// session, never per event), and only a write that took re-judges sockets.
			if (filled.length > 0 && fill.ownerUserId) await requestWsRevalidation();
		}
		if (isOwnerMismatch(priorRow, attribution)) {
			incrementIngestOwnerMismatch();
		}
	} else if (priorRow && existedBeforeThisCall) {
		// A genuinely pre-existing row — this call did not create it and did
		// not just lose a creation race for it. Ingest never fills an owner
		// here, even when both columns are still null: the owner is decided
		// only at creation, and an unassigned session (including one that
		// predates this feature) stays unassigned until an admin sets it
		// explicitly. The mismatch counter is independent of fill
		// eligibility and still applies to every existing-row event.
		if (isOwnerMismatch(priorRow, attribution)) {
			incrementIngestOwnerMismatch();
		}
	}

	// The redacted copy of the payload, built after every cheap refusal and before any change to
	// the session row. Normalization, the model, the task and the permission-wait id read the copy;
	// every other decision reads `payload`, and the dedup digest hashes it as it arrived.
	const prepared = await prepareHookPayloadForStorage(payload, ctx);
	if ("refused" in prepared) return { sessionId, isNew: false, session: null, events: [] };
	const stored: PreparedHookPayload = prepared;
	// A turn id or tool-use id a rule would change is absent from the copy, and is never written to
	// the session's metadata either: the ids the metadata keeps are the copy's.
	const idPayload = {
		...payload,
		turn_id: stored.payload.turn_id,
		tool_use_id: stored.payload.tool_use_id,
	} as HookEventPayload;

	// D21: compute the terminal-latch/closed-turn state from the metadata as
	// it stood *before* this event, then fold this event's own effects
	// (SessionEnd sets endedByEvent; a turn-scoped Stop/Interrupt records
	// closedTurnIds) into the metadata write below. A genuinely new row has
	// no prior metadata, so d21 is trivially {latched:false, closedTurn:false}.
	const priorMetadata = (priorRow?.metadata ?? {}) as Record<string, unknown>;
	const nowMs = Date.parse(now);
	const d21 = computeD21State(priorMetadata, idPayload, nowMs);
	const metadataUpdate = computeD21MetadataUpdate(priorMetadata, idPayload, now);

	// Update session based on event type. Any event other than SessionEnd
	// reanimates the session back to "active" — including events that
	// arrive after the lifecycle ticked it over to idle or completed. We
	// also clear endedAt so the reanimated session doesn't carry a stale
	// terminal timestamp forward. D21: inside the post-SessionEnd terminal
	// latch, status/endedAt/isWorking are held — the event is still stored
	// and broadcast (below), it just can't reanimate a completed session.
	const updates: Record<string, unknown> = { lastActivityAt: now };
	if (!d21.latched) {
		updates.status = "active";
		updates.endedAt = null;
	}
	if (metadataUpdate) updates.metadata = metadataUpdate;

	if (payload.cwd) updates.cwd = wellFormedText(payload.cwd);
	if (stored.payload.model) updates.model = stored.payload.model;

	// The machine the sender reported (display only, unauthenticated: nothing
	// here or anywhere else decides on it). Folded into this same UPDATE, and
	// only when it differs from the row already read above, so an unchanged
	// host costs no statement at all and a changed one costs none extra.
	const reportedHost = ctx.reportedHost ? redactShortForStorage(ctx.reportedHost, 128) : null;
	if (reportedHost && priorRow && reportedHost !== priorRow.reportedHost) {
		updates.reportedHost = reportedHost;
	}

	// Handle session end events
	if (eventType === "SessionEnd" && !d21.latched) {
		updates.status = "completed";
		updates.endedAt = now;
		updates.isWorking = false;
		updates.currentTurnStartedAt = null;
	}

	// Track working state: agent is working between prompt/tool start and
	// Stop/Interrupt. D21: a PreToolUse whose turn was already closed by a
	// prior Stop/Interrupt doesn't reopen isWorking (UserPromptSubmit always
	// starts a fresh turn, so closedTurn never suppresses it); latched
	// events don't touch isWorking at all.
	//
	// Acknowledgement model: a new prompt also acknowledges whatever the agent
	// produced before it (the user necessarily interacted with the previous
	// result), and Stop marks the agent turn as completed — the two
	// timestamps the WAITING/IDLE distinction is derived from (see
	// getOperationalStatus in src/shared/session-state.ts). lastActivityAt is
	// deliberately not used for this: Notification and other hooks bump it
	// too. Interrupt clears isWorking but stamps neither — the user cut the
	// turn short, so there is no finished result awaiting acknowledgement.
	//
	// The turn's start time follows the same transitions: a prompt starts a turn,
	// the first tool use of a turn nothing prompted does too (a tool event inside
	// a turn already under way keeps its start), and Stop/Interrupt/SessionEnd end it.
	if (eventType === "UserPromptSubmit" && !d21.latched) {
		updates.isWorking = true;
		updates.lastUserAcknowledgedAt = now;
		updates.currentTurnStartedAt = now;
	}
	if (eventType === "PreToolUse" && !d21.closedTurn && !d21.latched) {
		updates.isWorking = true;
		if (!priorRow?.isWorking || !priorRow.currentTurnStartedAt) updates.currentTurnStartedAt = now;
	}
	if ((eventType === "Stop" || eventType === "Interrupt") && !d21.latched) {
		updates.isWorking = false;
		updates.currentTurnStartedAt = null;
		if (eventType === "Stop") updates.lastAgentTurnCompletedAt = now;
	}

	// Increment tool use count for tool events
	if (eventType === "PostToolUse" || eventType === "PreToolUse") {
		if (eventType === "PostToolUse") {
			await getDb()
				.update(sessions)
				.set({ totalToolUses: sql`${sessions.totalToolUses} + 1` })
				.where(eq(sessions.sessionId, sessionId));
		}
	}

	// Extract current task from task events
	if (eventType === "TaskCreated" && stored.payload.task_subject) {
		updates.currentTask = stored.payload.task_subject;
	}

	// Try to extract git branch from tool responses
	if (eventType === "PostToolUse" && payload.tool_name === "Bash" && payload.tool_response) {
		const response = toolResponseText(payload.tool_response);
		const input = payload.tool_input as Record<string, unknown> | undefined;
		const command = typeof input?.command === "string" ? input.command : "";

		// Match "git branch", "git status", etc. responses that contain branch info
		if (
			command.includes("git") &&
			(command.includes("branch") || command.includes("status") || command.includes("rev-parse"))
		) {
			const branchMatch = response.match(/(?:On branch |^\* |HEAD -> )([^\s,)]+)/m);
			if (branchMatch) {
				updates.gitBranch = redactShortForStorage(branchMatch[1] as string);
			}
		}
	}

	let sessionEndFenced = false;
	if (metadataUpdate) {
		// An event that changes metadata (SessionEnd's endedByEvent, a turn-scoped Stop/Interrupt's closed
		// turn ids) merges against the row as it is NOW, in a late read-modify-write (FOR UPDATE on
		// Postgres), applying only the keys it changes. Writing back the snapshot read at the top of this
		// call would erase what a resume that settled in between wrote (managedResumeAt, a trimmed
		// permission wait) and bring back endedByEvent. Events with no metadata change keep their single
		// statement.
		await sessionEndSnapshotHook?.();
		sessionEndFenced = await withTransaction(async (tx) => {
			const read = tx
				.select({ metadata: sessions.metadata })
				.from(sessions)
				.where(eq(sessions.sessionId, sessionId))
				.limit(1);
			const [fresh] = await (config.dialect === "postgres" ? read.for("update") : read);
			const freshMetadata = (fresh?.metadata ?? {}) as Record<string, unknown>;
			// A resumed session is not ended by a hook (D14): the real end of a taken-over session comes from
			// the host's reports. Stored, with no lifecycle effect and no latch.
			// Nor is a session that holds an approval wait (AGEN-94): the card is still answerable.
			// The row is read, not just the derived wait: the wait is written a moment after the row commits.
			const resumed = eventType === "SessionEnd" && Boolean(freshMetadata.managedResumeAt);
			const holdsApproval =
				eventType === "SessionEnd" &&
				!resumed &&
				(hasApprovalWaitIds(
					(freshMetadata.permissionWait as PermissionWaitState | undefined)?.ids,
				) ||
					(await hasOpenApprovalRow(tx, sessionId)));
			if (resumed || holdsApproval) {
				const {
					status: _s,
					endedAt: _e,
					isWorking: _w,
					currentTurnStartedAt: _t,
					metadata: _m,
					...rest
				} = updates;
				// A held end still ends the turn: the working flag clears, only the lifecycle waits (AGEN-94).
				const kept = holdsApproval
					? {
							...rest,
							isWorking: updates.isWorking,
							currentTurnStartedAt: updates.currentTurnStartedAt,
						}
					: rest;
				await tx.update(sessions).set(kept).where(eq(sessions.sessionId, sessionId));
				return true;
			}
			const merged = computeD21MetadataUpdate(freshMetadata, idPayload, now);
			await tx
				.update(sessions)
				.set(merged ? { ...updates, metadata: merged } : updates)
				.where(eq(sessions.sessionId, sessionId));
			return false;
		});
	} else {
		await getDb().update(sessions).set(updates).where(eq(sessions.sessionId, sessionId));
	}
	// Decision 10: permission-wait tracking. Runs after the main update (not
	// folded into the early-snapshot `updates` object above) via its own late
	// read-modify-write transaction — see applyPermissionWaitTransition. D21:
	// gated by the same { latched, closedTurn } computed above for this event.
	await applyPermissionWaitTransition(sessionId, idPayload, d21, pushOrigin);

	// Resolve project_id based on cwd. Compare against the persisted value
	// so we only write when it actually changed.
	const [upserted] = await getDb()
		.select({ id: sessions.id, cwd: sessions.cwd, projectId: sessions.projectId })
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);
	if (upserted) {
		const resolvedProjectId = resolveProjectIdForCwd(upserted.cwd, getCachedProjects());
		if (resolvedProjectId !== upserted.projectId) {
			await getDb()
				.update(sessions)
				.set({ projectId: resolvedProjectId })
				.where(eq(sessions.id, upserted.id));
		}
	}

	if (isNew || eventType === "SessionStart") {
		await associateObservedSession({ sessionId });
	}

	// Store normalized timeline events. F140 (D21): oversize-stub semantics
	// come only from ctx.oversizeStub (server-set), never from the payload.
	const normalizedEvents = storableFromPrepared(
		stored,
		normalizeHookEvent(stored.payload, agentType, ctx.oversizeStub === true, {
			originalToolResponseChars: stored.originalToolResponseChars,
		}),
	);
	const isLegacyObserver =
		agentType === "codex_cli" && ctx.origin === "native" && !payload.transcript_path;
	let storedEvents: SessionEvent[];
	if (isLegacyObserver) {
		recordLegacyObserverDelivery();
		storedEvents = await insertNormalizedEvents(sessionId, normalizedEvents);
	} else {
		storedEvents = await insertHookEvents(sessionId, normalizedEvents, {
			kind: "hook_delivery",
			ctx,
			rawPayload: payload,
		});
	}

	// The row is stored (not a redelivery) and every write behind it has committed: now the settle candidate
	// and the every-turn push may act. A latched event does nothing.
	if (storedEvents.length > 0 && !d21.latched) {
		applyHookSettleEffects({
			sessionId,
			eventType,
			agentType,
			payload: idPayload,
			d21,
			stopAt: now,
			stored: storedEvents,
			pushOrigin,
		});
	}

	// Evaluate project alert rules for status_completed on SessionEnd.
	// Best-effort: rule evaluation failure must not block event ingestion.
	if (eventType === "SessionEnd" && !sessionEndFenced) {
		// The process has exited: a settling "Your turn" goes now, and a one-shot `claude -p` still gets its done push.
		if (storedEvents.length > 0) flushSettle(sessionId);
		void dispatchEvent({ type: "session_completed", sessionId }, pushOrigin);
		void evaluateAlertRules(sessionId, "completed").catch((err) => {
			console.error("[alert-rule] evaluateAlertRules(completed) threw:", err);
		});
	}

	// Fetch the fully updated session row so the broadcast path in the
	// ingest route does not need a second DB round-trip (eliminates N+1).
	const [finalSession] = await getDb()
		.select()
		.from(sessions)
		.where(eq(sessions.sessionId, sessionId))
		.limit(1);

	// finalSession is guaranteed to exist here — we just inserted or updated it.
	// The non-null assertion is safe; a missing row would indicate DB corruption.
	return { sessionId, isNew, session: finalSession!, events: storedEvents };
}

/**
 * P3 write path: mark a session as failed.
 *
 * Called from launch-dispatch when a launch_request transitions to "failed"
 * and the session has never produced a SessionEnd event (i.e. the agent never
 * started cleanly).
 */
export async function markSessionFailed(sessionId: string): Promise<void> {
	const now = new Date().toISOString();
	await getDb()
		.update(sessions)
		.set({ status: "failed", endedAt: now, isWorking: false, currentTurnStartedAt: null })
		.where(eq(sessions.sessionId, sessionId));
	void dispatchEvent({ type: "session_failed", sessionId });
	// Evaluate project alert rules for status_failed transition.
	// Best-effort: a rule evaluation failure must not block the caller.
	void evaluateAlertRules(sessionId, "failed").catch((err) => {
		console.error("[alert-rule] evaluateAlertRules(failed) threw:", err);
	});
}

// Process a semantic status update from CLAUDE.md snippet
/** How deep into a structured tool response its text is looked for, and how many strings are taken. */
const TOOL_TEXT_MAX_DEPTH = 6;
const TOOL_TEXT_MAX_STRINGS = 200;

function collectToolText(value: unknown, depth: number, out: string[]): void {
	if (out.length >= TOOL_TEXT_MAX_STRINGS) return;
	if (typeof value === "string") {
		out.push(value);
		return;
	}
	if (depth >= TOOL_TEXT_MAX_DEPTH || value === null || typeof value !== "object") return;
	for (const child of Array.isArray(value) ? value : Object.values(value)) {
		collectToolText(child, depth + 1, out);
	}
}

/**
 * The text of a Bash tool response, for matching. A structured response (an
 * object such as { stdout, stderr }, an array of content blocks, or either nested
 * in the other) carries the output in string leaves: those are joined by newlines
 * in order, so a real newline stays a newline (serialising the response to JSON
 * would turn it into a backslash and an n, which no pattern for a line start or an
 * end of word can then see). A response with no string within reach has no text to
 * match, and sets nothing.
 */
function toolResponseText(response: unknown): string {
	if (typeof response === "string") return response;
	const texts: string[] = [];
	collectToolText(response, 0, texts);
	return texts.join("\n");
}

/** True only for the declared SEMANTIC_STATUSES values. */
export function isSemanticStatus(value: unknown): value is SemanticStatus {
	return typeof value === "string" && (SEMANTIC_STATUSES as readonly string[]).includes(value);
}

/**
 * xander F90: `status` arrives from an ingest-keyed POST /hooks/status body
 * and is later rendered into LLM prompts, so anything outside the declared
 * set is dropped (the rest of the update still applies; ingest never errors).
 */
export async function processStatusUpdate(
	input: SemanticStatusUpdate,
	attribution: Attribution = { ownerUserId: null, ingestKeyId: null },
): Promise<boolean> {
	const { status, ...rest } = input;
	const update: SemanticStatusUpdate = isSemanticStatus(status) ? { ...rest, status } : rest;

	const existing = await getDb()
		.select()
		.from(sessions)
		.where(eq(sessions.sessionId, update.session_id))
		.limit(1);

	if (existing.length === 0) {
		return false; // Session not found
	}

	// A fork's status comes from its supervisor's stream, never from a status post (AGEN-117 T18).
	if (isForkRow(existing[0])) {
		incrementForkHookDropped();
		return false;
	}

	// Same rule and counter as a hook event: a key that is foreign to an owned
	// session can't reanimate it or rewrite its status, task or plan.
	if (!(await admitForeignKeyWrite(existing[0], attribution))) {
		incrementIngestForeignKeyDropped();
		return false;
	}

	const updates: Record<string, unknown> = {
		lastActivityAt: new Date().toISOString(),
		status: "active",
	};

	// Charged to the posting key, like a hook event. The session's task and plan are redacted
	// before they are written; the timeline rows are redacted by the insert.
	const sender = senderOfPoster({
		keyId: attribution.ingestKeyId ?? "anonymous",
		attribution,
	});
	if (update.status) updates.semanticStatus = update.status;
	if (update.task) updates.currentTask = await redactTextForStorage(update.task, sender);
	if (update.plan) {
		// Only strings are kept: anything else in a plan is not text this step could vouch for.
		updates.planSummary = await Promise.all(
			update.plan
				.filter((line): line is string => typeof line === "string")
				.map((line) => redactTextForStorage(line, sender)),
		);
	}

	await getDb().update(sessions).set(updates).where(eq(sessions.sessionId, update.session_id));

	const normalizedEvents = normalizeStatusEvents(update);
	await insertNormalizedEvents(update.session_id, normalizedEvents, { sender });

	return true;
}
