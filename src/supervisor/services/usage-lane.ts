/**
 * The usage lane (AGEN-164, managed plan Decision 1): where a headless prompt's usage waits when the server
 * can't take it right now. It is deliberately NOT part of the ordered outbox (`report-outbox.ts`, which this
 * module never imports): an additive report is order-independent (the server's receipt makes a repeat a
 * no-op), so it must never be a head that back-pressure keeps in front of state and event reports.
 *
 * Layout: `<home>/.agentpulse/supervisor-outbox/usage/u-<sha256(sessionId)[0:32]>.json`, 0600, in a 0700
 * directory, written atomically, created on the first write (a healthy host does no filesystem work). A file
 * holds `{ v: 1, sessionId, entries: [{ actionId, body, queuedAt, attempts }] }`; `body` is the route body
 * (model ids and integers, no text). The outbox loader only adopts `s-<32 hex>` directories, so it never
 * reads or removes this one. Nothing here writes a gap event or touches `ManagedEventsLost`.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { UsageRouteBody } from "../../shared/agent-usage.js";
import { writePrivateFileAtomicNoFollow } from "../../shared/private-file.js";
import { readPrivateFileNoFollow, trustedDirectory } from "./private-store.js";

export const USAGE_LANE_LIMITS = {
	entriesPerSession: 64,
	sessions: 256,
	maxAgeMs: 24 * 60 * 60 * 1000,
	sendsPerPass: 10,
	backoffBaseMs: 30_000,
	backoffMaxMs: 3_600_000,
	maxFileBytes: 512 * 1024,
} as const;

const LANE_RELATIVE_DIR = join(".agentpulse", "supervisor-outbox", "usage");
const FILE_PATTERN = /^u-[0-9a-f]{32}\.json$/;

export interface UsageLaneEntry {
	actionId: string;
	body: UsageRouteBody;
	queuedAt: number;
	attempts: number;
}

export interface UsageLaneCounters {
	/** Entries removed without a delivery: a refusal, the feature gone, or a cap. */
	usageLaneDropped: number;
	usageLaneAged: number;
	usageLaneInvalid: number;
}

/** What one send came to, as the gate classifies it. */
export type UsageLaneAnswer =
	| { kind: "ok" }
	| { kind: "retry"; retryAfterMs?: number }
	| { kind: "drop" };

export interface UsageLaneDrainIo {
	/** Posts one route body; never feeds the credential tripwire. */
	send(sessionId: string, bodyText: string): Promise<UsageLaneAnswer>;
	/** The gate's verdict for the session right now. */
	decide(sessionId: string): "send" | "excluded" | "blocked" | "refused";
	/** Whether the server still takes usage. */
	offers(): boolean;
}

export interface UsageLane {
	/** False once the directory proved untrusted; nothing is then read, written or removed. */
	readonly enabled: boolean;
	enqueue(sessionId: string, actionId: string, body: UsageRouteBody): boolean;
	sessions(): string[];
	/** Removes a session's file and entries (an exclusion purge: not counted as lost). */
	purge(sessionId: string): void;
	drain(io: UsageLaneDrainIo): Promise<void>;
	counters(): UsageLaneCounters;
}

interface SessionLane {
	file: string;
	entries: UsageLaneEntry[];
	nextAtMs: number;
	failures: number;
}

export const usageLaneFileName = (sessionId: string): string =>
	`u-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A stored entry is valid only as an additive report keyed by its own action id. */
function validEntry(raw: unknown, sessionId: string): UsageLaneEntry | null {
	if (!isRecord(raw)) return null;
	const { actionId, body, queuedAt, attempts } = raw;
	if (typeof actionId !== "string" || actionId === "") return null;
	if (typeof queuedAt !== "number" || !Number.isFinite(queuedAt)) return null;
	if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0) return null;
	if (!isRecord(body) || body.session_id !== sessionId || !isRecord(body.usage)) return null;
	const usage = body.usage;
	if (usage.merge !== "additive" || !Array.isArray(usage.models)) return null;
	for (const m of usage.models) if (!isRecord(m) || m.runKey !== actionId) return null;
	return { actionId, body: body as unknown as UsageRouteBody, queuedAt, attempts };
}

export function createUsageLane(deps: {
	home: string;
	now?: () => number;
	random?: () => number;
	log?: (line: string) => void;
}): UsageLane {
	const now = deps.now ?? Date.now;
	const random = deps.random ?? Math.random;
	const log = deps.log ?? ((line: string) => console.warn(line));
	const dir = join(deps.home, LANE_RELATIVE_DIR);
	const lanes = new Map<string, SessionLane>();
	const counters: UsageLaneCounters = {
		usageLaneDropped: 0,
		usageLaneAged: 0,
		usageLaneInvalid: 0,
	};
	let enabled = true;
	let warned = false;
	let loaded = false;

	function disable(why: string) {
		enabled = false;
		if (!warned) {
			warned = true;
			log(
				`[supervisor] the usage lane is off: ${why}. Usage can't be kept while the server is unreachable.`,
			);
		}
	}

	function ensureDir(): boolean {
		if (!enabled) return false;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
				disable("its directory can't be created");
				return false;
			}
		}
		if (!trustedDirectory(dir)) {
			disable("its directory isn't private to this account");
			return false;
		}
		return true;
	}

	/** Reads what an earlier run left, once. An untrusted directory disables the lane and nothing is read. */
	function load() {
		if (loaded) return;
		loaded = true;
		if (!existsSync(dir)) return;
		try {
			if (lstatSync(dir).isSymbolicLink() || !trustedDirectory(dir)) {
				disable("its directory isn't private to this account");
				return;
			}
		} catch {
			return;
		}
		for (const name of readdirSync(dir)) {
			if (!FILE_PATTERN.test(name)) continue;
			const path = join(dir, name);
			const read = readPrivateFileNoFollow(path, USAGE_LANE_LIMITS.maxFileBytes);
			if (read.kind === "absent" || read.kind === "untrusted") continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(read.text);
			} catch {
				parsed = null;
			}
			const sessionId =
				isRecord(parsed) && typeof parsed.sessionId === "string" ? parsed.sessionId : null;
			if (
				!isRecord(parsed) ||
				parsed.v !== 1 ||
				sessionId === null ||
				name !== usageLaneFileName(sessionId) ||
				!Array.isArray(parsed.entries)
			) {
				counters.usageLaneInvalid++;
				removeFile(path);
				continue;
			}
			const entries = parsed.entries
				.map((e) => validEntry(e, sessionId))
				.filter((e): e is UsageLaneEntry => e !== null);
			if (entries.length !== parsed.entries.length) counters.usageLaneInvalid++;
			if (entries.length === 0) {
				removeFile(path);
				continue;
			}
			if (lanes.size < USAGE_LANE_LIMITS.sessions) {
				lanes.set(sessionId, { file: path, entries, nextAtMs: 0, failures: 0 });
			}
		}
	}

	function removeFile(path: string) {
		try {
			unlinkSync(path);
		} catch {
			// already gone
		}
	}

	function save(sessionId: string, lane: SessionLane): boolean {
		if (lane.entries.length === 0) {
			removeFile(lane.file);
			lanes.delete(sessionId);
			return true;
		}
		try {
			writePrivateFileAtomicNoFollow(
				lane.file,
				JSON.stringify({ v: 1, sessionId, entries: lane.entries }),
			);
			return true;
		} catch {
			return false;
		}
	}

	function dropEntry(
		sessionId: string,
		lane: SessionLane,
		actionId: string,
		counter?: keyof UsageLaneCounters,
	) {
		lane.entries = lane.entries.filter((e) => e.actionId !== actionId);
		if (counter) counters[counter]++;
		save(sessionId, lane);
	}

	return {
		get enabled() {
			return enabled;
		},
		enqueue(sessionId, actionId, body) {
			load();
			if (!ensureDir()) return false;
			let lane = lanes.get(sessionId);
			if (!lane) {
				if (lanes.size >= USAGE_LANE_LIMITS.sessions) {
					counters.usageLaneDropped++;
					return false;
				}
				lane = {
					file: join(dir, usageLaneFileName(sessionId)),
					entries: [],
					nextAtMs: 0,
					failures: 0,
				};
				lanes.set(sessionId, lane);
			}
			if (lane.entries.some((e) => e.actionId === actionId)) return true;
			lane.entries.push({ actionId, body, queuedAt: now(), attempts: 0 });
			while (lane.entries.length > USAGE_LANE_LIMITS.entriesPerSession) {
				lane.entries.shift();
				counters.usageLaneDropped++;
			}
			if (!save(sessionId, lane)) {
				lane.entries = lane.entries.filter((e) => e.actionId !== actionId);
				if (lane.entries.length === 0) lanes.delete(sessionId);
				return false;
			}
			return true;
		},
		sessions() {
			load();
			return [...lanes.keys()];
		},
		purge(sessionId) {
			load();
			const lane = lanes.get(sessionId);
			if (!lane) return;
			removeFile(lane.file);
			lanes.delete(sessionId);
		},
		counters: () => ({ ...counters }),
		async drain(io) {
			load();
			if (!enabled || lanes.size === 0) return;
			let budget = USAGE_LANE_LIMITS.sendsPerPass;
			for (const [sessionId, lane] of [...lanes]) {
				if (budget <= 0) return;
				const verdict = io.decide(sessionId);
				if (verdict === "blocked") return;
				if (verdict === "excluded" || verdict === "refused") {
					removeFile(lane.file);
					lanes.delete(sessionId);
					continue;
				}
				if (!io.offers()) {
					counters.usageLaneDropped += lane.entries.length;
					removeFile(lane.file);
					lanes.delete(sessionId);
					continue;
				}
				for (const entry of [...lane.entries]) {
					if (now() - entry.queuedAt > USAGE_LANE_LIMITS.maxAgeMs) {
						dropEntry(sessionId, lane, entry.actionId, "usageLaneAged");
					}
				}
				if (lane.entries.length === 0 || now() < lane.nextAtMs) continue;
				const entry = lane.entries[0];
				if (!entry) continue;
				budget--;
				entry.attempts++;
				const answer = await io.send(sessionId, JSON.stringify(entry.body));
				if (answer.kind === "ok") {
					lane.failures = 0;
					lane.nextAtMs = 0;
					dropEntry(sessionId, lane, entry.actionId);
				} else if (answer.kind === "drop") {
					dropEntry(sessionId, lane, entry.actionId, "usageLaneDropped");
				} else {
					lane.failures++;
					const base = Math.min(
						USAGE_LANE_LIMITS.backoffMaxMs,
						USAGE_LANE_LIMITS.backoffBaseMs * 2 ** Math.min(lane.failures - 1, 7),
					);
					const jittered = Math.round(base * (1 + random() * 0.2));
					lane.nextAtMs = now() + Math.max(answer.retryAfterMs ?? 0, jittered);
					save(sessionId, lane);
				}
			}
		},
	};
}
