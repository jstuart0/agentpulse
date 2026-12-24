/**
 * Runs one analysis report (AGEN-165, D5, D8, D11, D14, D15, D16).
 *
 * Order, and what each step guarantees:
 *   1. Labs flag, then the awaited AI gate (`isAiActive`): a closed gate makes no model call.
 *   2. The requester's authority and every included session's consent are judged again, here and before each call.
 *   3. Sessions are assembled one after another (never in parallel), each with an equal share of the ledger budget,
 *      the loader's rows cut to the window by their own time (D15). The lease is renewed between sessions.
 *   4. Spend is reserved for two calls' worst case against the day's cap and the analysis share of it.
 *   5. One call, at most one repair, both through the one call site in `call()` below; then verify.
 *   6. The success write checks consent in its own transaction and stores the run purged if any is gone.
 * Every write after step 1 carries the run's lease token, so a run that was taken away writes nothing.
 */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import {
	ANALYSIS_PROMPT_VERSION,
	ANALYSIS_SCHEMA_VERSION,
	type AnalysisCoverage,
	type AnalysisCoverageSession,
	type AnalysisErrorCode,
	type AnalysisProvenance,
	type AnalysisScopeSession,
} from "../../../../shared/analysis-report.js";
import { getDb } from "../../../db/client.js";
import { aiAnalysisRuns, sessions } from "../../../db/schema/index.js";
import { withTransaction } from "../../../db/with-transaction.js";
import { OwnTurnBusyError } from "../../../util/own-turn.js";
import { isLabsFlagEnabled } from "../../labs-service.js";
import {
	type DefaultProvider,
	chargeClassOf,
	llmCodeOf,
	readDefaultProvider,
	readProviderKey,
} from "../../session-summary-service.js";
import { toDbTimestamp } from "../../util/db-time.js";
import { createFailureBreaker } from "../failure-breaker.js";
import { isAiActive } from "../feature.js";
import { maxCallCostCents, worstCaseInputTokens } from "../llm/call-cost.js";
import { priceCompletion } from "../llm/pricing.js";
import { getAdapter } from "../llm/registry.js";
import { LlmError, type LlmResponse } from "../llm/types.js";
import {
	type EvidenceBundle,
	EvidenceReadError,
	loadEvidence,
} from "../session-summary/evidence-loader.js";
import { buildLedgerAsync, userPromptTexts } from "../session-summary/ledger.js";
import { LEDGER_CHAR_BUDGET } from "../session-summary/limits.js";
import {
	BREAKER_FAILURES,
	BREAKER_MAX_ENTRIES,
	BREAKER_OPEN_STEPS_MS,
	breakerIdleDropMs,
	breakerWindowMs,
	summaryLeaseSeconds,
} from "../session-summary/service-limits.js";
import { collectUserPromptUrls } from "../session-summary/tripwire.js";
import {
	DEFAULT_DAILY_CAP_CENTS,
	type SpendReservation,
	recordUnknownOutcomeCharge,
	releaseReservedSpend,
	reserveSpendCents,
	settleReservedSpend,
	topUpReservation,
	unknownOutcomeCeilingCents,
	unknownOutcomeCents,
} from "../spend-service.js";
import { rejudgeRunAuthority } from "./authority.js";
import { type RepairKind, classifyStopReason, parseAnalysisAnswer } from "./output-schema.js";
import { type AnalysisSessionSection, buildAnalysisPrompt } from "./prompt.js";
import { ANALYSIS_CALL_OPTIONS, buildAnalysisLlmRequest } from "./request.js";
import {
	type ClaimedRun,
	type LinkOutcome,
	completeRun,
	consentLost,
	failRun,
	markSpendReserved,
	renewLease,
	renewLeaseIfConsented,
	requeueRun,
} from "./runs-store.js";
import { resolveWindowRange } from "./scope.js";
import { verifyAnalysis } from "./verify.js";

/** The share of the daily cap analysis may use (D11). */
export const ANALYSIS_SPEND_SHARE_PERCENT = 50;

const breaker = createFailureBreaker({
	windowMs: breakerWindowMs,
	idleDropMs: breakerIdleDropMs,
	steps: BREAKER_OPEN_STEPS_MS,
	failures: BREAKER_FAILURES,
	maxEntries: BREAKER_MAX_ENTRIES,
});
export const _analysisBreakerForTest = breaker;

/** This process's analysis reservations that are open, by run id (D11: counted with today's stored cost). */
const inFlightCents = new Map<string, number>();

export interface ExecuteOptions {
	/** Aborted by the worker's watchdog (lease expiry) or by graceful exit. */
	signal: AbortSignal;
	/** Why the signal fired; read after it does. */
	abortReason: () => "lease" | "shutdown" | "consent" | null;
	leaseSeconds?: number;
	callTimeoutMs?: number;
}

/** The Labs flag; the awaited AI gate (`isAiActive`) is written out at each call site so each can be mutation-tested. */
async function labsClosed(): Promise<AnalysisErrorCode | null> {
	return (await isLabsFlagEnabled("analysisReports")) ? null : "analysis_disabled";
}

function localDayStartIso(): string {
	const d = new Date();
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
}

/** The day's spend statement (`idx_ai_analysis_runs_updated` serves it); exported so a test can read its plan. */
export function todaysAnalysisQuery() {
	return getDb()
		.select({ total: sql<number>`COALESCE(SUM(${aiAnalysisRuns.costCents}), 0)` })
		.from(aiAnalysisRuns)
		.where(
			and(
				gte(aiAnalysisRuns.updatedAt, localDayStartIso()),
				eq(aiAnalysisRuns.spendReserved, true),
			),
		);
}

async function todaysAnalysisCents(): Promise<number> {
	const [row] = await todaysAnalysisQuery();
	let open = 0;
	for (const cents of inFlightCents.values()) open += cents;
	return Number(row?.total ?? 0) + open;
}

/**
 * Is there room for another run today: the unknown-outcome ceiling isn't reached and the analysis share of the
 * daily cap isn't spent (work-log scheduling, W5). A cheap pre-check; the run's own reservation is the authority.
 */
export async function analysisHasHeadroom(): Promise<boolean> {
	if (unknownOutcomeCents() >= unknownOutcomeCeilingCents()) return false;
	const share = Math.floor((DEFAULT_DAILY_CAP_CENTS * ANALYSIS_SPEND_SHARE_PERCENT) / 100);
	return (await todaysAnalysisCents()) < share;
}

/** Prefixes the ids that open each ledger line with the session's ordinal: `E12,E13` becomes `S2E12,S2E13`. */
export function compositeIds(ledgerText: string, ordinal: number): string {
	return ledgerText
		.split("\n")
		.map((line) =>
			line.replace(/^E\d+(?:,E\d+)*(?= )/, (ids) =>
				ids
					.split(",")
					.map((id) => `S${ordinal}${id}`)
					.join(","),
			),
		)
		.join("\n");
}

function inWindow(createdAt: string, from: string, to: string): boolean {
	return createdAt >= from && createdAt < to;
}

interface Assembled {
	sections: AnalysisSessionSection[];
	verifyInput: Array<{ ordinal: number; ledger: Awaited<ReturnType<typeof buildLedgerAsync>> }>;
	prompts: string[];
	links: LinkOutcome[];
	coverage: AnalysisCoverageSession[];
	excluded: string[];
}

async function assemble(
	run: ClaimedRun,
	scope: AnalysisScopeSession[],
	leaseSeconds: number,
	signal: AbortSignal,
): Promise<Assembled | "lost" | "busy" | "aborted"> {
	const from = toDbTimestamp(new Date(run.row.timeFrom));
	const to = toDbTimestamp(new Date(run.row.timeTo));
	const out: Assembled = {
		sections: [],
		verifyInput: [],
		prompts: [],
		links: [],
		coverage: [],
		excluded: [],
	};
	const charBudget = Math.floor(LEDGER_CHAR_BUDGET / Math.max(1, scope.length));
	// The window as event ids: the loader starts at its last id, so an earlier day of a long session is read.
	let idWindow = { lo: 1, hi: 0 };
	try {
		const range = await resolveWindowRange(new Date(run.row.timeFrom), new Date(run.row.timeTo));
		if (range) idWindow = range;
	} catch (error) {
		if (error instanceof OwnTurnBusyError) return "busy";
		throw error;
	}
	for (const entry of scope) {
		if (signal.aborted) return "aborted";
		const base = {
			sessionId: entry.sessionId,
			ordinal: entry.ordinal,
			label: entry.label,
			agentType: entry.agentType,
			machine: entry.machine,
		};
		let bundle: EvidenceBundle;
		try {
			bundle = await loadEvidence(entry.sessionId, idWindow);
		} catch (error) {
			if (error instanceof OwnTurnBusyError) return "busy";
			if (error instanceof EvidenceReadError) throw error;
			throw error;
		}
		const exclude = (exclusion: "deleted" | "no_events") => {
			out.excluded.push(entry.sessionId);
			out.links.push({ sessionId: entry.sessionId, included: false, exclusion });
			out.coverage.push({
				...base,
				included: false,
				exclusion,
				keyEventsUsed: 0,
				actionsUsed: 0,
				truncated: false,
				firstEventAt: null,
				lastEventAt: null,
			});
		};
		if (bundle.agentType === null) {
			exclude("deleted");
			continue;
		}
		const rows = bundle.rows.filter((r) => inWindow(r.createdAt, from, to));
		const firstPromptRows = bundle.firstPromptRows.filter((r) => inWindow(r.createdAt, from, to));
		if (rows.length === 0) {
			exclude("no_events");
			continue;
		}
		const ledger = await buildLedgerAsync({
			rows,
			firstPromptRows,
			scan: bundle.scan,
			agentType: bundle.agentType,
			charBudget,
		});
		const times = rows.map((r) => r.createdAt).sort();
		const truncated =
			bundle.scan.droppedByCap > 0 ||
			(!bundle.scan.reachedFirstEvent &&
				bundle.scan.oldestReadAt !== null &&
				bundle.scan.oldestReadAt > from);
		out.sections.push({
			ordinal: entry.ordinal,
			label: entry.label,
			agentType: entry.agentType,
			machine: entry.machine,
			projectId: entry.projectId,
			ledgerText: compositeIds(ledger.text, entry.ordinal),
			eventsRead: rows.length,
			eventsRepresented: ledger.coverage.eventsRepresented,
			droppedByBudget: ledger.coverage.droppedByBudget,
			firstEventAt: times[0] ?? null,
			lastEventAt: times.at(-1) ?? null,
		});
		out.verifyInput.push({ ordinal: entry.ordinal, ledger });
		out.prompts.push(...userPromptTexts({ rows, firstPromptRows }));
		out.links.push({ sessionId: entry.sessionId, included: true, exclusion: null });
		out.coverage.push({
			...base,
			included: true,
			exclusion: null,
			keyEventsUsed: ledger.entries.filter((e) => e.kind !== "command" && e.kind !== "edit").length,
			actionsUsed: ledger.entries.filter((e) => e.kind === "command" || e.kind === "edit").length,
			truncated,
			firstEventAt: times[0] ?? null,
			lastEventAt: times.at(-1) ?? null,
		});
		if (!(await renewLease(run.row.id, run.leaseToken, leaseSeconds))) return "lost";
	}
	return out;
}

async function existingSessionIds(ids: readonly string[]): Promise<string[]> {
	if (ids.length === 0) return [];
	const rows = await getDb()
		.select({ id: sessions.sessionId })
		.from(sessions)
		.where(inArray(sessions.sessionId, [...ids]));
	return rows.map((r) => r.id);
}

/** True while the requester may still run this and every included session still has valid consent. */
async function stillAllowed(
	run: ClaimedRun,
	included: readonly string[],
): Promise<AnalysisErrorCode | null> {
	// A session deleted since creation is excluded at assembly (and hides the run); it doesn't fail the run here.
	const existing = await existingSessionIds(included);
	const authorised = await withTransaction((tx) => rejudgeRunAuthority(run.row, existing, tx));
	if (!authorised) return "not_authorized";
	const lost = await withTransaction((tx) => consentLost(tx, run.row.id, false, true));
	return lost ? "consent_missing" : null;
}

/** True when the run's requester may still run it and every session it reads still has valid consent. */
export async function runStillAllowed(run: ClaimedRun): Promise<boolean> {
	const ids = ((run.row.scopeSessions ?? []) as AnalysisScopeSession[]).map((s) => s.sessionId);
	return (await stillAllowed(run, ids)) === null;
}

interface Spend {
	reservation: SpendReservation;
	settledCents: number;
	pendingInputCents: number;
	pendingMaxCents: number;
}

const OUTPUT_TOKENS = ANALYSIS_CALL_OPTIONS.maxTokens;

/** Runs one claimed run to its end. Never throws: every outcome is a guarded write. */
export async function executeRun(run: ClaimedRun, options: ExecuteOptions): Promise<void> {
	const runId = run.row.id;
	const leaseSeconds = options.leaseSeconds ?? summaryLeaseSeconds();
	const subject = run.row.subject;
	let spend: Spend | null = null;
	let links: LinkOutcome[] = [];
	// A work log's candidates beyond its cap are named at creation; every ending keeps them.
	const named = (run.row.excludedSessionIds ?? []) as string[];
	let excluded: string[] = named;

	const fail = async (code: AnalysisErrorCode, cost?: number) => {
		await failRun(runId, run.leaseToken, code, {
			links,
			excludedSessionIds: excluded,
			...(cost === undefined ? {} : { costCents: cost }),
		});
	};
	const settle = async (cents: number) => {
		if (!spend) return;
		const held = spend;
		spend = null;
		inFlightCents.delete(runId);
		try {
			await settleReservedSpend(held.reservation, { sessionId: null, actualCents: cents });
		} catch (error) {
			console.error(
				"[analysis] settlement failed",
				JSON.stringify({ name: (error as Error).name }),
			);
			await releaseReservedSpend(held.reservation).catch(() => undefined);
		}
	};

	try {
		const labsOff = await labsClosed();
		if (labsOff) return await fail(labsOff);
		if (!(await isAiActive())) return await fail("ai_inactive");
		const scope = (run.row.scopeSessions ?? []) as AnalysisScopeSession[];
		const ids = scope.map((s) => s.sessionId);
		const denied = await stillAllowed(run, ids);
		if (denied) return await fail(denied);
		if (breaker.retryAfterSeconds(subject) > 0) return await fail("provider_error");
		const provider = await readDefaultProvider();
		if (!provider) return await fail("no_provider");

		const assembled = await assemble(run, scope, leaseSeconds, options.signal);
		if (assembled === "lost") return;
		if (assembled === "aborted") return await fail("interrupted");
		if (assembled === "busy") {
			await requeueRun(runId, run.leaseToken, true);
			return;
		}
		links = assembled.links;
		excluded = [...new Set([...named, ...assembled.excluded])];
		if (assembled.sections.length === 0) return await fail("no_sessions");

		const built = buildAnalysisPrompt(assembled.sections, {
			from: run.row.timeFrom,
			to: run.row.timeTo,
		});
		const key = await readProviderKey(provider.id);
		if (key === null) return await fail("provider_auth");
		const userPromptUrls = collectUserPromptUrls(assembled.prompts);

		const reserved = await reserveFor(provider, built, runId, run.leaseToken);
		if ("code" in reserved) return await fail(reserved.code);
		spend = reserved.spend;
		const held = spend;

		const call = async (repair?: RepairKind): Promise<LlmResponse | AnalysisErrorCode> => {
			const labsNow = await labsClosed();
			if (labsNow) return labsNow;
			if (!(await isAiActive())) return "ai_inactive";
			const denial = await stillAllowed(
				run,
				assembled.links.filter((l) => l.included).map((l) => l.sessionId),
			);
			if (denial) return denial;
			const request = buildAnalysisLlmRequest(built, provider.model, {
				...(repair ? { repair } : {}),
				signal: options.signal,
				...(options.callTimeoutMs === undefined ? {} : { timeoutMs: options.callTimeoutMs }),
			});
			const sent = request.systemPrompt + request.transcriptPrompt;
			const worstInput = worstCaseInputTokens(sent);
			const maxCents = priceCompletion(provider.kind, provider.model, {
				inputTokens: worstInput,
				outputTokens: OUTPUT_TOKENS,
				estimated: true,
			});
			const needed = held.settledCents + maxCents;
			if (
				held.reservation.cents < needed &&
				!(await topUpReservation(held.reservation, needed - held.reservation.cents))
			) {
				return "spend_cap_reached";
			}
			inFlightCents.set(runId, held.reservation.cents);
			const adapter = getAdapter({
				kind: provider.kind,
				apiKey: key,
				baseUrl: provider.baseUrl ?? undefined,
			});
			held.pendingInputCents = priceCompletion(provider.kind, provider.model, {
				inputTokens: worstInput,
				outputTokens: 0,
				estimated: true,
			});
			held.pendingMaxCents = maxCents;
			// The last await before the send: a guarded renewal that also needs valid consent for every included
			// session. The request is built above; nothing between this line and `complete` may await
			// (`executor-send-order.guard.test.ts`), so a revocation can only land in the gap no code can close.
			const renewed = await renewLeaseIfConsented(runId, run.leaseToken, leaseSeconds);
			if (renewed !== "ok" || options.signal.aborted) {
				held.pendingInputCents = 0;
				held.pendingMaxCents = 0;
				return renewed === "consent_lost" ? "consent_missing" : "interrupted";
			}
			const response = await adapter.complete(request);
			breaker.recordSuccess(subject);
			const inputTokens = response.usage.estimated ? worstInput : response.usage.inputTokens;
			held.settledCents += priceCompletion(provider.kind, provider.model, {
				...response.usage,
				inputTokens,
			});
			held.pendingInputCents = 0;
			held.pendingMaxCents = 0;
			totals.inputTokens += inputTokens;
			totals.outputTokens += response.usage.outputTokens;
			totals.calls += 1;
			return response;
		};
		const totals = { inputTokens: 0, outputTokens: 0, calls: 0 };

		const parseWith = (text: string) => {
			let scrubbed = text;
			for (const nonce of built.nonces.slice(1)) scrubbed = scrubbed.split(nonce).join("");
			return parseAnalysisAnswer(scrubbed, built.nonces[0] ?? "");
		};

		const first = await call();
		if (typeof first === "string") {
			await settle(held.settledCents);
			return await fail(first, held.settledCents);
		}
		const firstStop = classifyStopReason(first.stopReason);
		if (firstStop === "refusal") {
			await settle(held.settledCents);
			return await fail("provider_refused", held.settledCents);
		}
		let draftResult: ReturnType<typeof parseWith> | null = null;
		let repair: RepairKind | null = null;
		if (firstStop === "length") repair = { kind: "truncated" };
		else {
			draftResult = parseWith(first.text);
			if (!draftResult.ok) repair = { kind: "parse", path: draftResult.path };
		}
		if (repair) {
			const second = await call(repair);
			if (typeof second === "string") {
				await settle(held.settledCents);
				return await fail(second, held.settledCents);
			}
			const secondStop = classifyStopReason(second.stopReason);
			if (secondStop === "refusal") {
				await settle(held.settledCents);
				return await fail("provider_refused", held.settledCents);
			}
			if (secondStop === "length") {
				await settle(held.settledCents);
				return await fail("output_truncated", held.settledCents);
			}
			draftResult = parseWith(second.text);
		}
		if (!draftResult?.ok) {
			await settle(held.settledCents);
			return await fail("parse_failed", held.settledCents);
		}

		const verified = verifyAnalysis({
			draft: draftResult.draft,
			sessions: assembled.verifyInput,
			nonces: built.nonces,
			userPromptUrls,
		});
		const provenance: AnalysisProvenance = {
			schemaVersion: ANALYSIS_SCHEMA_VERSION,
			promptVersion: ANALYSIS_PROMPT_VERSION,
			provider: { kind: provider.kind, model: provider.model },
			inputTokens: totals.inputTokens,
			outputTokens: totals.outputTokens,
			costCents: held.settledCents,
			calls: totals.calls,
			suspectReasons: verified.suspectReasons,
		};
		const coverage: AnalysisCoverage = {
			requestedFrom: run.row.timeFrom,
			requestedTo: run.row.timeTo,
			sessions: assembled.coverage,
		};
		const cost = held.settledCents;
		await settle(cost);
		await completeRun(
			runId,
			run.leaseToken,
			{
				report: verified.report,
				coverage,
				provenance,
				excludedSessionIds: [...new Set([...named, ...assembled.excluded])],
				scope,
				promptVersion: ANALYSIS_PROMPT_VERSION,
				providerKind: provider.kind,
				providerModel: provider.model,
				inputTokens: totals.inputTokens,
				outputTokens: totals.outputTokens,
				costCents: cost,
			},
			assembled.links,
		);
	} catch (error) {
		await settleFailure(error, spend, subject, options, settle, fail);
	} finally {
		inFlightCents.delete(runId);
		if (spend) await releaseReservedSpend((spend as Spend).reservation).catch(() => undefined);
	}
}

/** What an exception ended the run as, and what it cost (the summary's rules: only the code and status are read). */
async function settleFailure(
	error: unknown,
	spend: Spend | null,
	subject: string,
	options: ExecuteOptions,
	settle: (cents: number) => Promise<void>,
	fail: (code: AnalysisErrorCode, cost?: number) => Promise<void>,
): Promise<void> {
	const completed = spend?.settledCents ?? 0;
	let code: AnalysisErrorCode = "internal_error";
	let charge = completed + (spend?.pendingMaxCents ?? 0);
	let maxCharged = (spend?.pendingMaxCents ?? 0) > 0;
	if (options.signal.aborted) {
		code = options.abortReason() === "consent" ? "consent_missing" : "interrupted";
		maxCharged = false;
	} else if (error instanceof LlmError) {
		code = llmCodeOf(error) as AnalysisErrorCode;
		const cls = chargeClassOf(error);
		const inFlight =
			cls === "none"
				? 0
				: cls === "input"
					? (spend?.pendingInputCents ?? 0)
					: (spend?.pendingMaxCents ?? 0);
		charge = completed + inFlight;
		maxCharged = cls === "max" && (spend?.pendingMaxCents ?? 0) > 0;
	} else if (error instanceof OwnTurnBusyError) {
		code = "internal_error";
		charge = completed;
		maxCharged = false;
	} else if (!(error instanceof EvidenceReadError)) {
		console.error(
			"[analysis] run failed",
			JSON.stringify({ name: (error as Error)?.name ?? "unknown" }),
		);
	}
	if (maxCharged && spend) {
		breaker.recordFailure(subject);
		recordUnknownOutcomeCharge(charge, spend.reservation.date);
	}
	await settle(charge);
	await fail(code, charge);
}

async function reserveFor(
	provider: DefaultProvider,
	built: ReturnType<typeof buildAnalysisPrompt>,
	runId: string,
	leaseToken: string,
): Promise<{ spend: Spend } | { code: AnalysisErrorCode }> {
	const sentChars = built.systemPrompt.length + built.transcriptPrompt.length;
	const oneCall = maxCallCostCents(provider, {
		inputTokens: worstCaseInputTokens("x".repeat(sentChars)),
		outputTokens: OUTPUT_TOKENS,
	});
	const worst = oneCall * 2;
	if (unknownOutcomeCents() >= unknownOutcomeCeilingCents()) return { code: "spend_cap_reached" };
	const share = Math.floor((DEFAULT_DAILY_CAP_CENTS * ANALYSIS_SPEND_SHARE_PERCENT) / 100);
	if ((await todaysAnalysisCents()) + worst > share)
		return { code: "analysis_spend_share_reached" };
	const reservation = await reserveSpendCents(worst);
	if (!reservation) return { code: "spend_cap_reached" };
	if (!(await markSpendReserved(runId, leaseToken))) {
		await releaseReservedSpend(reservation);
		return { code: "interrupted" };
	}
	inFlightCents.set(runId, worst);
	return { spend: { reservation, settledCents: 0, pendingInputCents: 0, pendingMaxCents: 0 } };
}
