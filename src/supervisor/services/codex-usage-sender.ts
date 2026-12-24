/**
 * Sends the Codex observer's per-session usage to `POST /api/v1/hooks/usage` (AGEN-164). Posts are
 * fire-and-track: the scan never waits for one, so a slow server can't hold the hook path. Bounds: at most
 * 3 in flight, 50 started per scan pass, one per session per 30 s (plus one at a turn's end). A report is
 * "posted" only after a 200 whose body says `retry: false`; `retry: true` and any failure back that session
 * off 30 s doubling to 1 h, and a 429 waits its `Retry-After` times a random factor in [1, 1.2]. Reports are
 * cumulative, so a lost or repeated one changes nothing.
 */
import { randomInt } from "node:crypto";
import type { UsageEntryV1 } from "../../shared/agent-usage.js";
import { HOST_HEADER, ORIGIN_CODEX_OBSERVER, ORIGIN_HEADER } from "../../shared/hook-headers.js";
import { encodeReportedHostHeader } from "../../shared/reported-host.js";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const USAGE_POST_MIN_INTERVAL_MS = 30_000;
export const USAGE_POST_BACKOFF_START_MS = 30_000;
export const USAGE_POST_BACKOFF_MAX_MS = 60 * 60 * 1000;
export const USAGE_POSTS_IN_FLIGHT_MAX = 3;
export const USAGE_POSTS_PER_PASS_MAX = 50;
/** Sessions remembered at once; past it the least recently offered idle one is forgotten (it just posts again). */
export const USAGE_SENDER_SESSIONS_MAX = 4096;

interface SessionSendState {
	lastStartedAt: number;
	notBefore: number;
	backoffMs: number;
	postedSig: string | null;
	inFlight: boolean;
}

export interface UsageSenderDeps {
	serverUrl: string;
	apiKey: string | null;
	hostName?: string | null;
	fetchImpl?: FetchLike;
	now?: () => number;
	/** The Retry-After jitter in [1, 1.2); tests pin it. */
	jitter?: () => number;
}

export interface UsageSender {
	/** Start of a scan pass: resets the per-pass count. */
	beginPass(): void;
	/**
	 * Offers a session's entries. `force` skips the 30 s spacing (a turn ended). Returns after deciding;
	 * the post itself is not awaited.
	 */
	offer(sessionId: string, entries: UsageEntryV1[], force: boolean): void;
	/** Test seam: how many sessions are remembered. */
	size(): number;
	/** Test seam: resolves when nothing is in flight. */
	idle(): Promise<void>;
}

export function createUsageSender(deps: UsageSenderDeps): UsageSender {
	const { fetchImpl = fetch } = deps;
	const now = deps.now ?? Date.now;
	const jitter = deps.jitter ?? (() => 1 + randomInt(0, 200) / 1000);
	const sessions = new Map<string, SessionSendState>();
	let inFlight = 0;
	let startedThisPass = 0;
	const pending = new Set<Promise<void>>();

	const stateFor = (id: string): SessionSendState => {
		let s = sessions.get(id);
		if (!s) {
			s = { lastStartedAt: 0, notBefore: 0, backoffMs: 0, postedSig: null, inFlight: false };
			sessions.set(id, s);
			if (sessions.size > USAGE_SENDER_SESSIONS_MAX) {
				for (const [key, value] of sessions) {
					if (sessions.size <= USAGE_SENDER_SESSIONS_MAX) break;
					if (!value.inFlight && key !== id) sessions.delete(key);
				}
			}
		} else {
			sessions.delete(id);
			sessions.set(id, s);
		}
		return s;
	};

	function backOff(s: SessionSendState, retryAfterMs?: number) {
		if (retryAfterMs !== undefined) {
			s.notBefore = now() + retryAfterMs * jitter();
			return;
		}
		s.backoffMs = Math.min(
			USAGE_POST_BACKOFF_MAX_MS,
			s.backoffMs === 0 ? USAGE_POST_BACKOFF_START_MS : s.backoffMs * 2,
		);
		s.notBefore = now() + s.backoffMs;
	}

	async function send(
		sessionId: string,
		entries: UsageEntryV1[],
		sig: string,
		s: SessionSendState,
	) {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"X-Agent-Type": "codex_cli",
			[ORIGIN_HEADER]: ORIGIN_CODEX_OBSERVER,
		};
		const reportedHost = deps.hostName ? encodeReportedHostHeader(deps.hostName) : "";
		if (reportedHost) headers[HOST_HEADER] = reportedHost;
		if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
		try {
			const res = await fetchImpl(`${deps.serverUrl}/api/v1/hooks/usage`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					session_id: sessionId,
					usage: {
						v: 1,
						agent: "codex_cli",
						accounting: "openai",
						merge: "cumulative",
						observedAt: new Date(now()).toISOString(),
						models: entries,
					},
				}),
				// A redirect is never followed (the key would go with it); it reads as a failure and backs off.
				redirect: "manual",
				signal: AbortSignal.timeout(15_000),
			});
			if (res.status === 429) {
				const seconds = Number(res.headers.get("Retry-After"));
				backOff(s, (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000);
				return;
			}
			if (!res.ok) {
				backOff(s);
				return;
			}
			const body = (await res.json().catch(() => null)) as { retry?: unknown } | null;
			if (body && body.retry === false) {
				s.postedSig = sig;
				s.backoffMs = 0;
				s.notBefore = 0;
			} else {
				backOff(s);
			}
		} catch {
			backOff(s);
		} finally {
			s.inFlight = false;
			inFlight -= 1;
		}
	}

	return {
		beginPass() {
			startedThisPass = 0;
		},
		offer(sessionId, entries, force) {
			if (entries.length === 0) return;
			const s = stateFor(sessionId);
			const sig = JSON.stringify(entries);
			if (s.inFlight || s.postedSig === sig) return;
			const t = now();
			if (t < s.notBefore) return;
			if (!force && t - s.lastStartedAt < USAGE_POST_MIN_INTERVAL_MS) return;
			if (inFlight >= USAGE_POSTS_IN_FLIGHT_MAX || startedThisPass >= USAGE_POSTS_PER_PASS_MAX) {
				return;
			}
			s.inFlight = true;
			s.lastStartedAt = t;
			inFlight += 1;
			startedThisPass += 1;
			const p = send(sessionId, entries, sig, s).finally(() => pending.delete(p));
			pending.add(p);
		},
		size: () => sessions.size,
		async idle() {
			while (pending.size > 0) await Promise.all([...pending]);
		},
	};
}
