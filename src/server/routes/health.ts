import { Hono } from "hono";
import pkg from "../../../package.json" with { type: "json" };
import { config } from "../config.js";
import { isShuttingDown } from "../drain-state.js";
import { INSTALLER_SOURCES } from "../installers.js";
import { getDbFingerprint } from "../services/db-fingerprint.js";
import {
	getEventsDeduplicatedCounts,
	getLegacyObserverDeliveries,
} from "../services/event-dedup.js";
import { getIngestRedactionCounters } from "../services/ingest-redaction.js";
import { getRetentionStatus } from "../services/retention-service.js";
import { getSearchIndexStatus } from "../services/search/search-index-status.js";
import { getIngestUsageCounters } from "../services/session-usage-counters.js";
import { getSignedEnvelope, getUpdateStatus } from "../services/update-check.js";
import { computeChecksum } from "../util/checksum.js";
import {
	getBgErrorCount,
	getForkHookDroppedCount,
	getInFlightCount,
	getIngestForeignKeyDroppedCount,
	getIngestKeyBoundCount,
	getIngestOwnerMismatchCount,
	getIngestUnacknowledgeDroppedCount,
	getOversizeDropped,
	getRateLimitedDropped,
	getSessionCreationLimitedCount,
	getSkipHeaderDropped,
} from "./ingest-counters.js";

// Read version from package.json at module init — independent of how the
// process was launched (file-path invocation doesn't inject npm_package_version).
const APP_VERSION: string = pkg.version;

const health = new Hono();

/**
 * The `update` block for /health, from memory. Anything that goes wrong reading it reads as "nothing known": the
 * block still has its shape and `status` is never affected (a probe must not fail because of an update check).
 */
function safeUpdateBlock(): {
	block: {
		current: string;
		latest: string | null;
		state: string;
		stale: boolean;
		checkedAt: string | null;
	};
	envelope: () => string | null;
} {
	try {
		const { current, latest, state, stale, checkedAt } = getUpdateStatus();
		return {
			block: { current, latest, state, stale, checkedAt },
			envelope: () => {
				try {
					return getSignedEnvelope();
				} catch {
					return null;
				}
			},
		};
	} catch {
		return {
			block: {
				current: APP_VERSION,
				latest: null,
				state: "unverified",
				stale: false,
				checkedAt: null,
			},
			envelope: () => null,
		};
	}
}

// ── DB-ready gate (S-24) ──────────────────────────────────────────────────────
//
// The startupProbe polls /api/v1/health. We must return 503 until
// initializeDatabase() has completed all migrations so the probe does not
// pass early and allow livenessProbe to SIGKILL the pod mid-migration.
//
// index.ts calls markDbReady() immediately after `await initializeDatabase()`.
// initializeDatabase() is async since Phase 1 of the postgres-backend campaign
// (Decision 15). The event loop yields during the await, but because index.ts
// runs at module load time before Bun.serve() is called, no requests can land
// before the await resolves and markDbReady() fires. The 503 window is
// confined to the true migration period.
let _dbReady = false;

export function markDbReady(): void {
	_dbReady = true;
}

/** Reset db-ready gate to a known state for tests only — do not call in production code. */
export function _resetDbReadyForTest(ready = false): void {
	_dbReady = ready;
}

// D3/F20: checksums of the relay/statusline client scripts this server ships,
// so a running relay or statusline install can detect drift against the
// server it's talking to. `trimEnd` ignores trailing-newline-only diffs (the
// kind git/editors introduce without changing behavior). F165: they hash the
// installer sources embedded at build time, the exact strings /setup-relay.sh
// splices in, so there's nothing to read (or fail to read) at request time.
let clientChecksums: Promise<Record<string, string>> | null = null;

export function computeClientChecksums(): Promise<Record<string, string>> {
	clientChecksums ??= (async () => ({
		relay: await computeChecksum(INSTALLER_SOURCES.relay, { trimEnd: true }),
		statusline: await computeChecksum(INSTALLER_SOURCES.statusline, { trimEnd: true }),
	}))();
	return clientChecksums;
}

// GET /api/v1/health - Liveness probe + operator observability.
//
// Returns 503 until the database has finished initialising (startupProbe
// gate). Returns 200 always thereafter — even during graceful drain — so k8s
// liveness does not SIGKILL the pod before in-flight events finish draining.
//
// Fields added by P7 (audit findings A-H1, A-H3, S-M6):
//  - inFlight: number of async hook-processing tasks in progress.
//  - processingErrors: cumulative count of background processing failures.
//  - rateLimitedDropped: cumulative count of silently-dropped rate-limited hooks.
//  - oversizeDropped: cumulative count of hooks dropped for exceeding the
//    body-size cap (D16/F116), same shape as rateLimitedDropped.
//  - unacknowledgeDropped (AGEN security): cumulative count of
//    UserUnacknowledge hook deliveries dropped unconditionally -- "mark as
//    unseen" is never hook-reachable, regardless of ownership.
//  - foreignKeyDropped (team mode): cumulative count of hook events and native-name
//    writes dropped because the posting key is foreign to an owned session.
//  - forkHookDropped (AGEN-117): cumulative count of hook posts dropped because the session is a
//    takeover fork, whose timeline comes only from its supervisor's stream.
//  - ingestKeyBound (team mode): cumulative count of sessions whose first event from an
//    ownerless key recorded that key as the session's ingest key.
//  - sessionCreationLimited: cumulative count of new sessions dropped because the
//    posting key went over its per-minute creation limit.
//  - shuttingDown: true when drain has been triggered (readiness returns 503).
//  - dbReady: true only after initializeDatabase() completes (S-24).
//  - clients (D3/F20): relay/statusline script checksums (computeClientChecksums).
//  - retention (AGEN-24): last retention pass (rowsDeleted for events,
//    summariesDeleted for expired session summaries, receiptsDeleted for
//    managed-delivery receipts, analysisRunsDeleted, analysisReportsPurged and
//    analysisQuotaRowsDeleted for analysis runs (AGEN-165), uiLayoutReportsDeleted for
//    layout reports older than 30 days, durationMs, disabled) and
//    the next scheduled tick — see services/retention-service.ts.
//  - ingestRedaction (AGEN-146): counters only for the secret-redaction step on
//    the way into storage (pendingUnits, pendingJobs, unitsScanned, hits,
//    cutLeaves, backlogMarkers, errors, idsDropped, sessionIdRefused,
//    maxSliceMs, transcriptSyncInsertFailed, storageTextFixed (AGEN-39:
//    distinct strings and keys, per walk, whose U+0000 or lone surrogate was replaced)) — see
//    services/ingest-redaction.ts.
//  - searchIndexes (AGEN-27 / percy TB17): Postgres trigram search-index
//    presence ({ present, missing[] }), checked once at boot; null on
//    SQLite (not applicable) — see services/search/search-index-status.ts.
//  - update (AGEN-155): {current, latest, state, stale, checkedAt} from the update check's
//    memory. `?manifest=1` adds `releaseManifest`, the verified signed envelope or null. Never
//    a database read, and never a reason for `status` to be anything but ok.
//  - instance.dbFingerprint (hosts-visibility fix): first 12 hex chars of
//    sha256("agentpulse-db-fingerprint:" + installation_id) — a
//    non-reversible way for the dashboard to detect it's talking to more
//    than one SQLite database behind a load balancer (SQLite is
//    single-instance only). On Postgres every replica shares one database,
//    so this is always a single, stable value. Never the raw
//    installation_id, and derived with a different salt than anything
//    telemetry.ts sends, so it can't be correlated against a telemetry
//    ping. See services/db-fingerprint.ts.
health.get("/health", async (c) => {
	if (!_dbReady) {
		return c.json(
			{
				status: "starting",
				service: "agentpulse",
				timestamp: new Date().toISOString(),
				dbReady: false,
			},
			503,
		);
	}
	const clients = await computeClientChecksums();
	const dbFingerprint = await getDbFingerprint();
	const update = safeUpdateBlock();
	return c.json({
		status: "ok",
		service: "agentpulse",
		version: APP_VERSION,
		timestamp: new Date().toISOString(),
		inFlight: getInFlightCount(),
		processingErrors: getBgErrorCount(),
		rateLimitedDropped: getRateLimitedDropped(),
		oversizeDropped: getOversizeDropped(),
		ingestOwnerMismatch: getIngestOwnerMismatchCount(),
		foreignKeyDropped: getIngestForeignKeyDroppedCount(),
		forkHookDropped: getForkHookDroppedCount(),
		ingestKeyBound: getIngestKeyBoundCount(),
		sessionCreationLimited: getSessionCreationLimitedCount(),
		unacknowledgeDropped: getIngestUnacknowledgeDroppedCount(),
		skipHeaderDropped: getSkipHeaderDropped(),
		shuttingDown: isShuttingDown(),
		dbReady: true,
		clients,
		eventsDeduplicated: getEventsDeduplicatedCounts(),
		legacyObserverDeliveries: getLegacyObserverDeliveries(),
		ingestRedaction: getIngestRedactionCounters(),
		ingestUsage: getIngestUsageCounters(),
		retention: getRetentionStatus(),
		searchIndexes: getSearchIndexStatus(),
		instance: { dbFingerprint, dialect: config.dialect },
		// From memory: no database read, and no state here ever changes `status`.
		update: {
			...update.block,
		},
		// The signed envelope as it was served, for an updater that can't reach the release feed itself.
		...(c.req.query("manifest") === "1" ? { releaseManifest: update.envelope() } : {}),
	});
});

// GET /api/v1/ready - Readiness probe.
//
// Returns 503 the moment shuttingDown is true (drain endpoint or SIGTERM),
// so Traefik stops routing new traffic while in-flight events finish.
// Returns 200 when not shutting down (pod is ready to accept requests).
health.get("/ready", (c) => {
	if (isShuttingDown()) {
		return c.json({ ready: false, reason: "draining" }, 503);
	}
	return c.json({ ready: true });
});

export { health };
