import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { TranscriptSyncStatus } from "../../shared/transcript-sync-status.js";
import type { AgentType, SessionEvent } from "../../shared/types.js";
import { config } from "../config.js";
import { getDb } from "../db/client.js";
import { sessions, transcriptCursors } from "../db/schema/index.js";
import { type NormalizedEvent, createAssistantTranscriptEvent } from "./event-normalizer.js";
import { insertNormalizedEvents } from "./event-processor.js";
import { noteTranscriptSyncInsertFailed, redactShortForStorage } from "./ingest-redaction.js";
import { getMode } from "./instance-mode.js";
import { notifySessionEvents } from "./notifier.js";
import {
	type ServerRulesView,
	createServerRulesView,
	detectContainer,
} from "./transcript-exclude.js";
import {
	TRANSCRIPT_OPERATIONAL_REASONS,
	TRANSCRIPT_POLICY_REASONS,
	type TranscriptFs,
	type TranscriptOperationalReason,
	type TranscriptPolicyReason,
	type TranscriptRoots,
	checkCwdLexically,
	openTranscript,
	resolveTranscriptRoots,
} from "./transcript-path.js";

// Polling-based by design. LISTEN/NOTIFY would replace setInterval on Postgres
// in a follow-up campaign — see thoughts/postgres-followup-plans/listen-notify-transcript-sync.md.

/**
 * Transcript sync worker (WS3, hardened by AGEN-163). Scans active-session transcript files out-of-band from
 * the request path, inserts assistant-visible deltas as timeline events, and delegates fanout to the
 * notifier service.
 *
 * Design invariants:
 *   - a file is read only through transcript-path.ts's `openTranscript` (a regular file under the agent's own
 *     transcript directory, bound to the session by its real name) and only when this machine's exclude rules
 *     allow it and the switch (`AGENTPULSE_TRANSCRIPT_SYNC`) is on;
 *   - bounded per-tick work: 3 passes, each reading at most 1 MiB (4 MiB for one long line);
 *   - the cursor lives in `transcript_cursors`, never in `sessions.metadata`; it resets when the file's head
 *     hash changes or the file shrinks, and a partial last line waits for its newline;
 *   - fairness (D10): a hot queue of the 400 most recently active sessions, walked from `servePosition`, and a
 *     sweep batch of 10 walked in `session_id` order, so a quiet session is still visited eventually.
 */

const TICK_INTERVAL_MS = 2_000;
const HOT_SLOTS = 2;
const SWEEP_SLOTS = 1;
const TICK_BUDGET = HOT_SLOTS + SWEEP_SLOTS;
const HOT_QUEUE_SIZE = 400;
const SWEEP_BATCH_SIZE = 10;
const REBUILD_EVERY_TICKS = 10;
const ROOTS_REFRESH_MS = 60_000;
/** How long a `rejected` verdict stands before the path is judged again (L2). */
const REJECTED_TTL_MS = 24 * 60 * 60 * 1000;

const READ_CAP_BYTES = 1024 * 1024;
const LONG_LINE_CAP_BYTES = 4 * 1024 * 1024;
const MAX_LINES_PER_PASS = 500;
const HEAD_BYTES = 4096;

const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;
const BACKOFF_SCAN_IDS = 200;
const MAP_LIMIT = 5_000;
const LOG_LIMIT_PER_HOUR = 50;
const HOUR_MS = 3_600_000;
const MAX_DISTINCT_LINE_CWDS = 256;

type SessionRow = {
	sessionId: string;
	agentType: AgentType;
	transcriptPath: string | null;
	cwd: string | null;
	lastActivityAt: string;
	metadata: Record<string, unknown> | null;
};

function parseClaudeTranscriptDelta(lines: string[]): NormalizedEvent[] {
	const events: NormalizedEvent[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as Record<string, unknown>;
			if (entry.type !== "assistant") continue;
			const message = entry.message as Record<string, unknown> | undefined;
			const content = Array.isArray(message?.content) ? message.content : [];
			for (const block of content) {
				const item = block as Record<string, unknown>;
				if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
					events.push(
						createAssistantTranscriptEvent(
							item.text.trim(),
							{
								transcript_uuid: entry.uuid,
								transcript_timestamp: entry.timestamp,
								transcript_type: "assistant",
							},
							"claude_transcript_text",
						),
					);
				}
			}
		} catch {
			// Ignore malformed lines.
		}
	}
	return events;
}

// This function and src/supervisor/services/codex-observer.ts's
// processRolloutFile() both parse Codex rollout files, but with different
// shapes and for different purposes (assistant-message-only deltas here vs.
// full hook-event replay there). Consolidating the two parsers is an
// explicit non-goal this campaign — see "Out of scope" in
// thoughts/shared/plans/active/2026-07-17-deliver-client-currency-remediation.md.
// Unknown rollout entry types (including 0.143.0+'s "WorldState" variant)
// are silently skipped here too, via the `entry.type !== "event_msg"` guard.
function parseCodexTranscriptDelta(lines: string[]): NormalizedEvent[] {
	const events: NormalizedEvent[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as Record<string, unknown>;
			if (entry.type !== "event_msg") continue;
			const payload = entry.payload as Record<string, unknown> | undefined;
			if (
				payload?.type !== "agent_message" ||
				typeof payload.message !== "string" ||
				!payload.message.trim()
			) {
				continue;
			}
			events.push(
				createAssistantTranscriptEvent(
					payload.message.trim(),
					{
						transcript_timestamp: entry.timestamp,
						transcript_type: "agent_message",
						phase: payload.phase,
					},
					"codex_transcript_agent_message",
				),
			);
		} catch {
			// Ignore malformed lines.
		}
	}
	return events;
}

// Partial: an observed agent type with no registered transcript parser
// (e.g. copilot_cli) is skipped entirely rather than defaulting to either
// existing parser (D5 Pattern A' observed domain).
const TRANSCRIPT_PARSERS: Partial<Record<AgentType, (lines: string[]) => NormalizedEvent[]>> = {
	claude_code: parseClaudeTranscriptDelta,
	codex_cli: parseCodexTranscriptDelta,
};

/** A cursor write that failed inside the insert's transaction (the rows rolled back with it). */
class CursorWriteError extends Error {
	constructor(override readonly cause: unknown) {
		super("transcript cursor write failed");
	}
}

export function parseTranscriptDelta(agentType: AgentType, lines: string[]): NormalizedEvent[] {
	const parser = TRANSCRIPT_PARSERS[agentType];
	return parser ? parser(lines) : [];
}

/**
 * The working directories the lines name (Claude: a top-level `cwd`; Codex: `payload.cwd`), so each can be
 * judged against the exclude rules before anything is stored (D9). A line is parsed when it holds `"cwd"` or any
 * `\u` escape (the only way to spell the key another way, e.g. `"c\u0077d"`), so no spelling escapes the judge.
 */
export function transcriptCwds(lines: string[], limit = MAX_DISTINCT_LINE_CWDS + 1): string[] {
	const found = new Set<string>();
	for (const line of lines) {
		if (!line.includes('"cwd"') && !line.includes("\\u")) continue;
		try {
			const entry = JSON.parse(line) as Record<string, unknown>;
			const payload = entry.payload as Record<string, unknown> | undefined;
			for (const value of [entry.cwd, payload?.cwd]) {
				if (typeof value === "string" && value.length > 0) found.add(value);
			}
		} catch {
			// Malformed lines are skipped by the parser too.
		}
		if (found.size >= limit) break;
	}
	return [...found];
}

type Slice = {
	lines: string[];
	offset: number;
	skipping: boolean;
	bytesRead: number;
	lineTooLong: boolean;
};

async function readAt(
	handle: {
		read(
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		): Promise<{ bytesRead: number }>;
	},
	position: number,
	length: number,
): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return buffer.subarray(0, filled);
}

/**
 * D6: at most 1 MiB and 500 complete lines a pass. An unfinished first line grows the pass to 4 MiB of reading in all, the first 1 MiB included; a line
 * still without a newline at 4 MiB is skipped, over later passes if need be. The offset moves only past a
 * newline or past skipped bytes, so a partial last line waits for its end.
 */
export async function readTranscriptSlice(
	handle: Parameters<typeof readAt>[0],
	offset: number,
	size: number,
	skipping: boolean,
	/** What is left of the pass's 4 MiB of reading (the head read counts against it). */
	budget = LONG_LINE_CAP_BYTES,
): Promise<Slice> {
	const none = (at: number, skip: boolean, bytesRead: number, lineTooLong = false): Slice => ({
		lines: [],
		offset: at,
		skipping: skip,
		bytesRead,
		lineTooLong,
	});
	if (offset >= size) return none(offset, skipping, 0);

	let bytesRead = 0;
	let base = offset;
	let buf = await readAt(handle, base, Math.min(READ_CAP_BYTES, size - base));
	bytesRead += buf.length;
	let start = 0;

	if (skipping) {
		const lf = buf.indexOf(0x0a);
		if (lf === -1) return none(base + buf.length, true, bytesRead);
		start = lf + 1;
	}

	let firstLf = buf.indexOf(0x0a, start);
	if (firstLf === -1) {
		const lineStart = base + start;
		const reachedEnd = base + buf.length >= size;
		if (reachedEnd) return none(lineStart, false, bytesRead);
		// The first line is longer than one read: keep what was read and read on, so a pass never reads more
		// than 4 MiB in all (a skipped remainder before the line counts against the same budget).
		const have = buf.subarray(start);
		base = lineStart;
		const more = await readAt(
			handle,
			base + have.length,
			Math.min(budget - buf.length, size - base - have.length),
		);
		bytesRead += more.length;
		buf = Buffer.concat([have, more]);
		start = 0;
		firstLf = buf.indexOf(0x0a);
		if (firstLf === -1) {
			if (bytesRead >= budget) return none(base + buf.length, true, bytesRead, true);
			return none(base, false, bytesRead);
		}
	}

	let end = start;
	for (let count = 0; count < MAX_LINES_PER_PASS; count++) {
		const idx = buf.indexOf(0x0a, end);
		if (idx === -1) break;
		end = idx + 1;
	}
	const lines = buf.subarray(start, end).toString("utf8").split("\n").filter(Boolean);
	return { lines, offset: base + end, skipping: false, bytesRead, lineTooLong: false };
}

type CursorRow = typeof transcriptCursors.$inferSelect;

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function legacyOffset(metadata: Record<string, unknown> | null | undefined): number | null {
	const value = (metadata?.transcriptCursor as { offset?: unknown } | undefined)?.offset;
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function emptyCounts(): TranscriptSyncStatus["counts"] {
	return {
		rejected: Object.fromEntries(TRANSCRIPT_POLICY_REASONS.map((r) => [r, 0])) as Record<
			TranscriptPolicyReason,
			number
		>,
		operational: Object.fromEntries(TRANSCRIPT_OPERATIONAL_REASONS.map((r) => [r, 0])) as Record<
			TranscriptOperationalReason,
			number
		>,
		excluded: 0,
		excludeUndecided: 0,
		linesTooLong: 0,
		bytesRead: 0,
		identityResets: 0,
	};
}

export type TranscriptSyncOptions = {
	/** Fixed transcript roots (tests). Without them they are resolved from `env`/`home` and refreshed every 60 s. */
	roots?: TranscriptRoots;
	env?: Readonly<Record<string, string | undefined>>;
	home?: string;
	rulesView?: ServerRulesView;
	/** The instance mode, read once per tick under `auto`. */
	mode?: () => Promise<string>;
	/** The switch; defaults to `config.transcriptSync`. */
	setting?: () => "auto" | "on" | "off";
	clock?: () => number;
	fs?: TranscriptFs;
	random?: () => number;
	containerProbe?: () => boolean;
	/** How many entries the backoff and the logged-session memory hold (5,000; smaller in tests). */
	mapLimit?: number;
	platform?: NodeJS.Platform;
	uid?: number | null;
};

type Verdict = "served" | "free";

/**
 * Round-robin scheduler state. See the module comment: a hot queue and a sweep batch, each with a position
 * that lives in process memory only.
 */
export class TranscriptSyncWorker {
	private interval: ReturnType<typeof setInterval> | null = null;
	private busy = false;

	private tickCount = 0;
	/** Set when rejected rows were cleared: the queues are built again on the next tick. */
	private rebuildNow = false;
	/** The rules version the `excluded` rows were judged under (L2). */
	private rulesVersionSeen: number | null = null;
	private hot: SessionRow[] = [];
	private sweep: SessionRow[] = [];
	private servePosition: string | null = null;
	private sweepCursor: string | null = null;
	private seeded = false;

	private roots: TranscriptRoots | null;
	private rootsKey: string | null = null;
	private rootsAt = 0;
	private codexHomeIgnoredFlag = false;
	private warning: "rules_home_mismatch" | undefined;

	private readonly backoff = new Map<
		string,
		{ until: number; delay: number; lastActivityAt: string }
	>();
	private backoffScan = 0;
	/** Swept sessions that went into backoff and are still unreleased: re-checked every tick, bounded by `mapLimit`. */
	private readonly sweepBackedOff = new Map<string, SessionRow>();
	private readonly loggedSessions = new Map<string, true>();
	private logWindowStart = 0;
	private logCount = 0;
	private logSuppressed = 0;

	private active = false;
	private reason: TranscriptSyncStatus["reason"];
	private ticked = false;
	private counts = emptyCounts();

	private readonly env: Readonly<Record<string, string | undefined>>;
	private readonly home: string;
	private readonly rules: ServerRulesView;
	private readonly fixedRoots: boolean;
	private readonly mode: () => Promise<string>;
	private readonly settingFn: () => "auto" | "on" | "off";
	private readonly clock: () => number;
	private readonly random: () => number;
	private readonly containerProbe: () => boolean;
	private readonly mapLimit: number;

	constructor(private readonly options: TranscriptSyncOptions = {}) {
		this.env = options.env ?? process.env;
		this.home = options.home ?? homedir();
		this.rules = options.rulesView ?? createServerRulesView(this.home);
		this.roots = options.roots ?? null;
		this.fixedRoots = options.roots !== undefined;
		this.mode = options.mode ?? (() => getMode());
		this.settingFn = options.setting ?? (() => config.transcriptSync);
		this.clock = options.clock ?? Date.now;
		this.random = options.random ?? Math.random;
		this.containerProbe = options.containerProbe ?? (() => detectContainer(this.env));
		this.mapLimit = options.mapLimit ?? MAP_LIMIT;
	}

	start() {
		if (this.interval) return;
		this.interval = setInterval(() => {
			void this.tick();
		}, TICK_INTERVAL_MS);
		console.log(
			`[transcript-sync] worker started (tick=${TICK_INTERVAL_MS}ms, budget=${TICK_BUDGET}, setting=${this.settingFn()})`,
		);
	}

	stop() {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
	}

	/** D11: what `GET /instance` shows. Without a tick yet, `off` is already known. */
	getStatus(caller: { manage: boolean }): TranscriptSyncStatus {
		const setting = this.settingFn();
		let active = this.active;
		let reason = this.reason;
		if (setting === "off") {
			active = false;
			reason = "off";
		} else if (!this.ticked) {
			active = false;
			reason = undefined;
		}
		const status: TranscriptSyncStatus = {
			setting,
			active,
			rules: this.rules.state(),
			counts: structuredClone(this.counts),
		};
		if (reason) status.reason = reason;
		if (caller.manage && reason !== "team_mode") status.rulesHome = this.rules.home;
		if (this.warning) status.warning = this.warning;
		return status;
	}

	/** Drive a single tick. Exposed so tests can run one iteration. */
	async tick(): Promise<number> {
		if (this.busy) return 0;
		this.busy = true;
		try {
			const now = this.clock();
			this.flushLogWindow(now);
			if (!(await this.gate())) return 0;
			await this.rejudgeExcludedOnRulesChange();
			await this.refreshRoots(now);
			if (!this.roots) return 0;
			// M1: the exclude rules can't be seen (a container with no exclude file of its own). Only an
			// explicit `on` reads anyway: it means "I know".
			if (this.warning && this.settingFn() === "auto") {
				this.active = false;
				this.reason = "rules_unverifiable";
				return 0;
			}

			if (this.rebuildNow || this.tickCount % REBUILD_EVERY_TICKS === 0) {
				this.rebuildNow = false;
				await this.rebuild();
			}
			this.tickCount++;
			await this.releaseBackoffsForActivity();

			const visited = new Set<string>();
			let served = await this.serveSweep(SWEEP_SLOTS, visited, now);
			served += await this.serveHot(TICK_BUDGET - served, visited, now);
			if (served < TICK_BUDGET) served += await this.serveSweep(TICK_BUDGET - served, visited, now);
			return served;
		} catch (err) {
			console.error("[transcript-sync] tick error:", err);
			return 0;
		} finally {
			this.busy = false;
		}
	}

	/** The switch, the mode and the rules: false when nothing may be read this tick. */
	private async gate(): Promise<boolean> {
		this.ticked = true;
		const setting = this.settingFn();
		if (setting === "off") {
			this.active = false;
			this.reason = "off";
			return false;
		}
		if (setting === "auto") {
			let solo = false;
			try {
				solo = (await this.mode()) === "solo";
			} catch {
				solo = false;
			}
			if (!solo) {
				this.active = false;
				this.reason = "team_mode";
				return false;
			}
		}
		if (this.rules.refresh() === "invalid") {
			this.active = false;
			this.reason = "rules_invalid";
			return false;
		}
		this.active = true;
		this.reason = undefined;
		return true;
	}

	/**
	 * L2: an `excluded` verdict was a rule's, so when the rules change (a rule removed, or the file gone) the
	 * rows are judged again. They go back to `ok` with their offset kept, so nothing already read is read twice.
	 * The first look of a process does the same: the rules may have changed while the server was down.
	 */
	private async rejudgeExcludedOnRulesChange(): Promise<void> {
		const version = this.rules.version();
		if (this.rulesVersionSeen === version) return;
		this.rulesVersionSeen = version;
		await getDb()
			.update(transcriptCursors)
			.set({ state: "ok", rejectReason: null })
			.where(eq(transcriptCursors.state, "excluded"));
		this.rebuildNow = true;
	}

	private async refreshRoots(now: number): Promise<void> {
		if (this.fixedRoots) return;
		if (this.roots && now - this.rootsAt < ROOTS_REFRESH_MS) return;
		const first = this.rootsKey === null;
		const resolved = await resolveTranscriptRoots({
			env: this.env,
			home: this.home,
			fs: this.options.fs,
		});
		this.rootsAt = now;
		this.roots = resolved.roots;
		this.codexHomeIgnoredFlag = resolved.codexHomeIgnored;
		const anyRootExists = Object.values(resolved.roots).some((list) => list?.some((r) => r.real));
		this.warning =
			this.rules.state() === "none" && anyRootExists && this.containerProbe()
				? "rules_home_mismatch"
				: undefined;
		// The first resolution also clears: a restart may have changed the environment the stored verdicts
		// were judged under, and a rejected row costs one lexical check to judge again.
		if (first || resolved.key !== this.rootsKey) {
			this.rootsKey = resolved.key;
			this.backoff.clear();
			await getDb().delete(transcriptCursors).where(eq(transcriptCursors.state, "rejected"));
			this.rebuildNow = true;
		}
	}

	private eligible() {
		return and(
			isNotNull(sessions.transcriptPath),
			ne(sessions.status, "completed"),
			// Slice G: isArchived is the canonical archive truth; status='archived'
			// is a legacy value. An archived session should not be polled for
			// transcript updates even if its status is still 'active'.
			eq(sessions.isArchived, false),
			or(isNull(transcriptCursors.state), eq(transcriptCursors.state, "ok")),
		);
	}

	private selectRows() {
		return getDb()
			.select({
				sessionId: sessions.sessionId,
				agentType: sessions.agentType,
				transcriptPath: sessions.transcriptPath,
				cwd: sessions.cwd,
				lastActivityAt: sessions.lastActivityAt,
				metadata: sessions.metadata,
			})
			.from(sessions)
			.leftJoin(transcriptCursors, eq(transcriptCursors.sessionId, sessions.sessionId));
	}

	/** A fork's history is a copy of the original's, and its own turns are reported by the host (AGEN-117 T6). */
	private static isFork(row: SessionRow): boolean {
		return Boolean(row.metadata?.forkedFromSessionId);
	}

	/** D10: the hot queue (400 newest, by id) and the next sweep batch (10 by id, wrapping). */
	private async rebuild(): Promise<void> {
		// L2: a `rejected` verdict is a path's, and a path can be fixed without the roots changing, so it
		// expires too.
		await getDb()
			.delete(transcriptCursors)
			.where(
				and(
					eq(transcriptCursors.state, "rejected"),
					lte(transcriptCursors.updatedAt, new Date(this.clock() - REJECTED_TTL_MS).toISOString()),
				),
			);
		if (!this.seeded) {
			this.seeded = true;
			const [counted] = await getDb()
				.select({ n: sql<number>`count(*)` })
				.from(sessions)
				.leftJoin(transcriptCursors, eq(transcriptCursors.sessionId, sessions.sessionId))
				.where(this.eligible());
			const total = Number(counted?.n ?? 0);
			if (total > 0) {
				const at = Math.min(total - 1, Math.floor(this.random() * total));
				const [seed] = await this.selectRows()
					.where(this.eligible())
					.orderBy(asc(sessions.sessionId))
					.limit(1)
					.offset(at);
				if (seed) {
					this.sweepCursor = seed.sessionId;
					this.servePosition = seed.sessionId;
				}
			}
		}

		const hotRows = (await this.selectRows()
			.where(this.eligible())
			.orderBy(desc(sessions.lastActivityAt))
			.limit(HOT_QUEUE_SIZE)) as SessionRow[];
		this.hot = hotRows
			.filter((r) => !TranscriptSyncWorker.isFork(r))
			.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));

		const after = this.sweepCursor;
		let batch = (await this.selectRows()
			.where(after === null ? this.eligible() : and(this.eligible(), gt(sessions.sessionId, after)))
			.orderBy(asc(sessions.sessionId))
			.limit(SWEEP_BATCH_SIZE)) as SessionRow[];
		if (batch.length < SWEEP_BATCH_SIZE && after !== null) {
			const wrapped = (await this.selectRows()
				.where(and(this.eligible(), lte(sessions.sessionId, after)))
				.orderBy(asc(sessions.sessionId))
				.limit(SWEEP_BATCH_SIZE - batch.length)) as SessionRow[];
			batch = batch.concat(wrapped);
		}
		if (batch.length > 0) this.sweepCursor = batch[batch.length - 1].sessionId;
		const inHot = new Set(this.hot.map((r) => r.sessionId));
		this.sweep = batch.filter((r) => !inHot.has(r.sessionId) && !TranscriptSyncWorker.isFork(r));
	}

	/** A new hook means the next tick looks at once: a backed-off session whose activity moved is released. */
	private async releaseBackoffsForActivity(): Promise<void> {
		if (this.backoff.size === 0) return;
		const ids = [...this.backoff.keys()];
		if (this.backoffScan >= ids.length) this.backoffScan = 0;
		const rotating = ids.slice(this.backoffScan, this.backoffScan + BACKOFF_SCAN_IDS);
		this.backoffScan += BACKOFF_SCAN_IDS;
		// The sessions about to be served are always checked, whatever the rotation reached: with more
		// backed-off sessions than one slice, a newly active one must not wait for its turn in the scan.
		const queued = new Set<string>();
		for (const r of this.hot) queued.add(r.sessionId);
		for (const r of this.sweep) queued.add(r.sessionId);
		for (const id of this.sweepBackedOff.keys()) queued.add(id);
		const slice = [...new Set([...rotating, ...ids.filter((id) => queued.has(id))])];
		const rows = await getDb()
			.select({ sessionId: sessions.sessionId, lastActivityAt: sessions.lastActivityAt })
			.from(sessions)
			.where(inArray(sessions.sessionId, slice));
		for (const row of rows) {
			const entry = this.backoff.get(row.sessionId);
			if (entry && entry.lastActivityAt !== row.lastActivityAt) {
				this.backoff.delete(row.sessionId);
				// A swept session left the batch when it was served: put it back so the next tick serves it.
				const swept = this.sweepBackedOff.get(row.sessionId);
				if (swept && !this.sweep.some((q) => q.sessionId === row.sessionId))
					this.sweep.unshift(swept);
			}
		}
		// An entry leaves the set when it was released or its backoff ran out.
		const nowMs = this.clock();
		for (const id of [...this.sweepBackedOff.keys()]) {
			const entry = this.backoff.get(id);
			if (!entry || entry.until <= nowMs) this.sweepBackedOff.delete(id);
		}
	}

	private isBackedOff(id: string, now: number): boolean {
		const entry = this.backoff.get(id);
		return entry !== undefined && entry.until > now;
	}

	private async noteBackoff(row: SessionRow, now: number): Promise<void> {
		// The row came from a rebuild up to 10 ticks ago: the activity stamp that releases this entry has to be
		// the current one, or the next tick would see "newer activity" and release it at once.
		const [fresh] = await getDb()
			.select({ lastActivityAt: sessions.lastActivityAt })
			.from(sessions)
			.where(eq(sessions.sessionId, row.sessionId))
			.limit(1);
		const lastActivityAt = fresh?.lastActivityAt ?? row.lastActivityAt;
		const previous = this.backoff.get(row.sessionId);
		const delay = previous ? Math.min(previous.delay * 2, BACKOFF_MAX_MS) : BACKOFF_START_MS;
		this.backoff.delete(row.sessionId);
		this.backoff.set(row.sessionId, { until: now + delay, delay, lastActivityAt });
		while (this.backoff.size > this.mapLimit) {
			const oldest = this.backoff.keys().next().value;
			if (oldest === undefined) break;
			this.backoff.delete(oldest);
		}
	}

	private async serveHot(slots: number, visited: Set<string>, now: number): Promise<number> {
		let served = 0;
		const list = this.hot;
		if (slots <= 0 || list.length === 0) return 0;
		let startAt = list.findIndex(
			(r) => this.servePosition === null || r.sessionId > this.servePosition,
		);
		if (startAt === -1) startAt = 0;
		const dropped: string[] = [];
		for (let step = 0; step < list.length && served < slots; step++) {
			const row = list[(startAt + step) % list.length];
			if (visited.has(row.sessionId) || this.isBackedOff(row.sessionId, now)) continue;
			visited.add(row.sessionId);
			const verdict = await this.runPass(row, now);
			if (verdict === "free") {
				dropped.push(row.sessionId);
				continue;
			}
			served++;
			this.servePosition = row.sessionId;
		}
		if (dropped.length > 0) this.hot = this.hot.filter((r) => !dropped.includes(r.sessionId));
		return served;
	}

	private async serveSweep(slots: number, visited: Set<string>, now: number): Promise<number> {
		let served = 0;
		const dropped: string[] = [];
		for (const row of [...this.sweep]) {
			if (served >= slots) break;
			if (visited.has(row.sessionId) || this.isBackedOff(row.sessionId, now)) continue;
			visited.add(row.sessionId);
			const verdict = await this.runPass(row, now);
			// A served row leaves the batch; so does one dropped as excluded or rejected.
			dropped.push(row.sessionId);
			if (verdict === "served") served++;
			if (this.backoff.has(row.sessionId)) {
				this.sweepBackedOff.delete(row.sessionId);
				this.sweepBackedOff.set(row.sessionId, row);
				while (this.sweepBackedOff.size > this.mapLimit) {
					const oldest = this.sweepBackedOff.keys().next().value;
					if (oldest === undefined) break;
					this.sweepBackedOff.delete(oldest);
				}
			}
		}
		if (dropped.length > 0) this.sweep = this.sweep.filter((r) => !dropped.includes(r.sessionId));
		return served;
	}

	private async runPass(queued: SessionRow, now: number): Promise<Verdict> {
		try {
			// The queued row can be ten ticks old: a hook since then may have given the session its cwd or
			// its transcript path, and the judgement has to use what is stored now.
			const [fresh] = (await this.selectRows()
				.where(eq(sessions.sessionId, queued.sessionId))
				.limit(1)) as SessionRow[];
			if (!fresh) return "free";
			return await this.syncTranscriptForSession(fresh, now);
		} catch (err) {
			console.error("[transcript-sync] Session sync error:", err);
			return "served";
		}
	}

	private async syncTranscriptForSession(row: SessionRow, now: number): Promise<Verdict> {
		if (!row.transcriptPath || !this.roots) return "free";
		const cursor = await this.loadCursor(row.sessionId);
		if (cursor && cursor.state !== "ok") return "free";

		const opened = await openTranscript({
			agentType: row.agentType,
			sessionId: row.sessionId,
			path: row.transcriptPath,
			roots: this.roots,
			fs: this.options.fs,
			platform: this.options.platform,
			uid: this.options.uid,
		});
		if (!opened.ok) {
			if (opened.kind === "policy") {
				this.counts.rejected[opened.reason]++;
				this.logRejection(row, opened.reason, now);
				await this.saveState(row.sessionId, "rejected", opened.reason, now);
				return "free";
			}
			this.counts.operational[opened.reason]++;
			if (opened.reason !== "missing") this.logRejection(row, opened.reason, now);
			await this.noteBackoff(row, now);
			return "served";
		}

		const { handle } = opened;
		try {
			const preRead = this.judgeDirectories(row.cwd, opened.realDir);
			if (preRead === "excluded") {
				this.counts.excluded++;
				await this.saveState(row.sessionId, "excluded", null, now);
				return "free";
			}
			if (preRead === "undecided") {
				this.counts.excludeUndecided++;
				await this.noteBackoff(row, now);
				return "served";
			}
			if (preRead === "rules_invalid") return "served";

			const size = opened.size;
			const headLen = Math.min(size, HEAD_BYTES);
			const head = headLen > 0 ? await readAt(handle, 0, headLen) : Buffer.alloc(0);

			let offset = cursor?.byteOffset ?? null;
			let skipping = cursor?.skipping ?? false;
			let storedHeadLen = cursor?.headLen ?? 0;
			let storedHeadHash = cursor?.headHash ?? null;
			let reset = false;
			if (cursor) {
				if (storedHeadHash !== null && storedHeadLen > 0) {
					const comparable =
						head.length >= storedHeadLen ? sha256(head.subarray(0, storedHeadLen)) : null;
					if (comparable !== storedHeadHash) reset = true;
				}
			} else {
				offset = legacyOffset(row.metadata);
				storedHeadLen = 0;
				storedHeadHash = null;
			}
			offset = offset ?? 0;
			if (offset > size) reset = true;
			if (reset) {
				offset = 0;
				skipping = false;
				this.counts.identityResets++;
			}
			// Widen the stored head up to 4 KiB as the file grows; a reset starts from what is there now.
			const newHeadLen = head.length;
			const newHeadHash = newHeadLen > 0 ? sha256(head) : null;

			const slice = await readTranscriptSlice(
				handle,
				offset,
				size,
				skipping,
				LONG_LINE_CAP_BYTES - head.length,
			);
			this.counts.bytesRead += slice.bytesRead;
			if (slice.lineTooLong) this.counts.linesTooLong++;

			if (slice.lines.length > 0) {
				const lineVerdict = this.judgeLineCwds(slice.lines);
				if (lineVerdict === "excluded") {
					this.counts.excluded++;
					await this.saveState(row.sessionId, "excluded", null, now);
					return "free";
				}
				if (lineVerdict === "undecided") {
					this.counts.excludeUndecided++;
					await this.noteBackoff(row, now);
					return "served";
				}
				if (lineVerdict === "rules_invalid") return "served";
			}

			const normalizedEvents = parseTranscriptDelta(row.agentType, slice.lines);
			this.backoff.delete(row.sessionId);
			const unchanged =
				cursor !== null &&
				!reset &&
				cursor.byteOffset === slice.offset &&
				cursor.skipping === slice.skipping &&
				cursor.fileDev === opened.dev &&
				cursor.fileIno === opened.ino &&
				cursor.headLen === newHeadLen &&
				cursor.headHash === newHeadHash;
			const progress = {
				offset: slice.offset,
				dev: opened.dev,
				ino: opened.ino,
				headHash: newHeadHash,
				headLen: newHeadLen,
				skipping: slice.skipping,
				now,
			};
			let insertedEvents: SessionEvent[] = [];
			let cursorWritten = false;
			if (normalizedEvents.length > 0) {
				try {
					// The rows and the cursor that covers them commit together: a failure between them can
					// neither lose the cursor's advance nor re-store the batch on the next pass.
					insertedEvents = await insertNormalizedEvents(row.sessionId, normalizedEvents, {
						afterRows: async (tx) => {
							if (unchanged) return;
							try {
								await this.saveProgress(row.sessionId, progress, tx);
							} catch (error) {
								throw new CursorWriteError(error);
							}
						},
					});
					cursorWritten = true;
				} catch (error) {
					// A cursor that could not be written rolled the rows back: the next pass reads the same lines.
					if (error instanceof CursorWriteError) throw error.cause;
					// One bad batch must not hold the cursor back for ever: the lines are skipped, counted, and
					// the sync goes on from the end of what was read.
					noteTranscriptSyncInsertFailed();
					console.error(
						JSON.stringify({
							kind: "transcript_sync_insert_failed",
							level: "error",
							// A database error can echo row parameters: redacted before it is cut.
							error: redactShortForStorage(
								error instanceof Error ? error.message : String(error),
								500,
							),
						}),
					);
				}
			}
			if (insertedEvents.length > 0) notifySessionEvents(row.sessionId, insertedEvents);
			if (!unchanged && !cursorWritten) await this.saveProgress(row.sessionId, progress);
			return "served";
		} finally {
			await handle.close().catch(() => undefined);
		}
	}

	/** D9: the session's `cwd` and the transcript's real directory, before anything is read. */
	private judgeDirectories(cwd: string | null, realDir: string) {
		const first = this.rules.judge(cwd);
		if (first !== "allowed") return first;
		return this.rules.judge(realDir);
	}

	/** D9: every distinct `cwd` named in the lines just read. */
	private judgeLineCwds(lines: string[]) {
		if (this.rules.state() === "none") return "allowed" as const;
		const cwds = transcriptCwds(lines);
		if (cwds.length > MAX_DISTINCT_LINE_CWDS) return "undecided" as const;
		let verdict: "allowed" | "undecided" = "allowed";
		for (const cwd of cwds) {
			const judged = this.rules.judge(cwd);
			if (judged === "excluded" || judged === "rules_invalid") return judged;
			if (judged === "undecided") verdict = "undecided";
		}
		return verdict;
	}

	private async loadCursor(sessionId: string): Promise<CursorRow | null> {
		const [row] = await getDb()
			.select()
			.from(transcriptCursors)
			.where(eq(transcriptCursors.sessionId, sessionId))
			.limit(1);
		return row ?? null;
	}

	private async saveProgress(
		sessionId: string,
		p: {
			offset: number;
			dev: string;
			ino: string;
			headHash: string | null;
			headLen: number;
			skipping: boolean;
			now: number;
		},
		// biome-ignore lint/suspicious/noExplicitAny: dialect-portable, same shape as withTransaction's tx
		db: any = getDb(),
	): Promise<void> {
		const values = {
			byteOffset: p.offset,
			fileDev: p.dev,
			fileIno: p.ino,
			headHash: p.headHash,
			headLen: p.headLen,
			skipping: p.skipping,
			updatedAt: new Date(p.now).toISOString(),
		};
		// `state` is not named in the update, so a row marked excluded or rejected stays that way.
		await db
			.insert(transcriptCursors)
			.values({ sessionId, ...values })
			.onConflictDoUpdate({ target: transcriptCursors.sessionId, set: values });
	}

	private async saveState(
		sessionId: string,
		state: "excluded" | "rejected",
		reason: string | null,
		now: number,
	): Promise<void> {
		const values = { state, rejectReason: reason, updatedAt: new Date(now).toISOString() };
		await getDb()
			.insert(transcriptCursors)
			.values({ sessionId, ...values })
			.onConflictDoUpdate({ target: transcriptCursors.sessionId, set: values });
	}

	/** One line per session per process, at most 50 an hour, never the path (D8). */
	private logRejection(row: SessionRow, reason: string, now: number): void {
		if (this.loggedSessions.has(row.sessionId)) return;
		if (this.logWindowStart === 0) this.logWindowStart = now;
		if (this.logCount >= LOG_LIMIT_PER_HOUR) {
			this.logSuppressed++;
			return;
		}
		this.logCount++;
		this.loggedSessions.set(row.sessionId, true);
		while (this.loggedSessions.size > this.mapLimit) {
			const oldest = this.loggedSessions.keys().next().value;
			if (oldest === undefined) break;
			this.loggedSessions.delete(oldest);
		}
		console.warn(
			JSON.stringify({
				kind: "transcript_path_rejected",
				reason,
				agentType: row.agentType,
				sessionId: row.sessionId,
			}),
		);
	}

	private flushLogWindow(now: number): void {
		if (this.logWindowStart === 0 || now - this.logWindowStart < HOUR_MS) return;
		if (this.logSuppressed > 0) {
			console.warn(
				JSON.stringify({ kind: "transcript_path_rejected_suppressed", count: this.logSuppressed }),
			);
		}
		this.logWindowStart = now;
		this.logCount = 0;
		this.logSuppressed = 0;
	}

	/** Where the two walks stand (process memory only); for diagnostics and tests. */
	positions(): { servePosition: string | null; sweepCursor: string | null } {
		return { servePosition: this.servePosition, sweepCursor: this.sweepCursor };
	}

	/** True when `CODEX_HOME` was set to something the roots ignored (for the boot warning). */
	get ignoredRelativeCodexHome(): boolean {
		return this.codexHomeIgnoredFlag;
	}
}

export const transcriptSyncWorker = new TranscriptSyncWorker();

export function startTranscriptSync() {
	transcriptSyncWorker.start();
}

export function stopTranscriptSync() {
	transcriptSyncWorker.stop();
}

export type { TranscriptSyncStatus };

export function getTranscriptSyncStatus(caller: { manage: boolean }): TranscriptSyncStatus {
	return transcriptSyncWorker.getStatus(caller);
}

/** The cwd lexical check, re-exported so the worker's callers and tests share one rule. */
export { checkCwdLexically };
