/**
 * The analysis report's verifier (AGEN-165, D9, D16). Pure.
 *
 *  - Citations are composite `S<n>E<id>`; an id the run never offered (unknown session, unknown event) is
 *    dropped, so a stored id always resolves to evidence.
 *  - An accomplishment keeps `record_verified` only when a cited fact satisfies `backsAccomplishment` (an
 *    observed edit that didn't fail, or an observed validation that passed): a passing `ls` verifies nothing.
 *  - A validation is judged per session, against that session's own ledger, and is `passed` only when every
 *    session it cites passes. Anything the sessions disagree on is `unknown`.
 *  - Every string is scrubbed (invisible characters, both fence nonces, redaction) and run through the safety
 *    check; a flagged string is replaced by the fixed held-back text.
 */
import {
	ANALYSIS_HELD_BACK_TEXT,
	type AnalysisAccomplishment,
	type AnalysisDraft,
	type AnalysisItem,
	type AnalysisReport,
	type AnalysisValidation,
} from "../../../../shared/analysis-report.js";
import {
	type LedgerFactForVerify,
	type LedgerForVerify,
	backsAccomplishment,
	judgeValidation,
	scrubber,
} from "../session-summary/claim-evidence.js";
import { type TripwireContext, checkText } from "../session-summary/tripwire.js";

export interface AnalysisSessionLedger {
	ordinal: number;
	ledger: LedgerForVerify;
}

export interface VerifyAnalysisInput {
	draft: AnalysisDraft;
	sessions: readonly AnalysisSessionLedger[];
	nonces: readonly string[];
	userPromptUrls: ReadonlySet<string>;
}

export interface VerifiedAnalysis {
	report: AnalysisReport;
	/** Tripwire reason codes of the strings that were held back, de-duplicated. */
	suspectReasons: string[];
}

const CITATION = /^S([1-9]\d*)E(\d+)$/;

interface Resolved {
	/** The ids that resolve, in the order the model gave them, once each. */
	ids: string[];
	bySession: Map<number, LedgerFactForVerify[]>;
	all: LedgerFactForVerify[];
}

function resolveEvidence(
	cited: readonly string[],
	ledgers: ReadonlyMap<number, LedgerForVerify>,
): Resolved {
	const out: Resolved = { ids: [], bySession: new Map(), all: [] };
	const seen = new Set<string>();
	for (const id of cited) {
		if (seen.has(id)) continue;
		const match = CITATION.exec(id);
		if (!match) continue;
		const ordinal = Number(match[1]);
		const fact = ledgers.get(ordinal)?.ids.get(`E${match[2]}`);
		if (!fact) continue;
		seen.add(id);
		out.ids.push(id);
		out.all.push(fact);
		const list = out.bySession.get(ordinal) ?? [];
		list.push(fact);
		out.bySession.set(ordinal, list);
	}
	return out;
}

function judgeAcrossSessions(
	claimed: AnalysisValidation["outcome"],
	resolved: Resolved,
	ledgers: ReadonlyMap<number, LedgerForVerify>,
): AnalysisValidation["outcome"] {
	if (claimed === "unknown") return "unknown";
	if (resolved.bySession.size === 0) return "unknown";
	const results = new Set<string>();
	for (const [ordinal, facts] of resolved.bySession) {
		const ledger = ledgers.get(ordinal);
		if (!ledger) return "unknown";
		results.add(judgeValidation(claimed, facts, ledger).result);
	}
	return results.size === 1
		? (results.values().next().value as string) === claimed
			? claimed
			: "unknown"
		: "unknown";
}

export function verifyAnalysis(input: VerifyAnalysisInput): VerifiedAnalysis {
	const ledgers = new Map(input.sessions.map((s) => [s.ordinal, s.ledger] as const));
	const scrub = scrubberFor(input.nonces);
	const context: TripwireContext = {
		userPromptUrls: input.userPromptUrls,
		recordedPaths: input.sessions.flatMap((s) => s.ledger.recorded.paths),
		recordedCommands: input.sessions.flatMap((s) => s.ledger.recorded.commands),
	};
	const reasons = new Set<string>();

	const text = (value: string, keepNewlines = false): string => {
		const cleaned = scrub(value, keepNewlines);
		const hits = checkText(cleaned, context);
		if (hits.length === 0) return cleaned;
		for (const hit of hits) reasons.add(hit);
		return ANALYSIS_HELD_BACK_TEXT;
	};
	const item = <T extends AnalysisItem>(raw: T, resolved: Resolved): AnalysisItem => ({
		summary: text(raw.summary),
		...(raw.detail === undefined ? {} : { detail: text(raw.detail) }),
		evidence: resolved.ids,
	});

	const accomplishments: AnalysisAccomplishment[] = input.draft.accomplishments.map((raw) => {
		const resolved = resolveEvidence(raw.evidence, ledgers);
		const backed = resolved.all.some(backsAccomplishment);
		const verification =
			raw.verification === "record_verified" && !backed ? "agent_claimed" : raw.verification;
		return { ...item(raw, resolved), verification };
	});
	const validations: AnalysisValidation[] = input.draft.validations.map((raw) => {
		const resolved = resolveEvidence(raw.evidence, ledgers);
		return { ...item(raw, resolved), outcome: judgeAcrossSessions(raw.outcome, resolved, ledgers) };
	});
	const plain = (raws: readonly AnalysisItem[]): AnalysisItem[] =>
		raws.map((raw) => item(raw, resolveEvidence(raw.evidence, ledgers)));

	return {
		report: {
			overview: text(input.draft.overview, true),
			accomplishments,
			validations,
			unfinished: plain(input.draft.unfinished),
			decisions: plain(input.draft.decisions),
		},
		suspectReasons: [...reasons].sort(),
	};
}

/** A scrubber that removes every fence nonce, one after the other. */
function scrubberFor(nonces: readonly string[]) {
	const steps = nonces.map((nonce) => scrubber(nonce, undefined));
	return (value: string, keepNewlines = false): string => {
		let out = value;
		for (const step of steps) out = step(out, true);
		const last = steps.at(-1) ?? scrubber("", undefined);
		return last(out, keepNewlines);
	};
}
