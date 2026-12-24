/**
 * The evidence rules shared by the session summary's verifier and the analysis
 * report's verifier: what counts as OBSERVED proof of a claim, how a validation
 * result is judged, and the text scrubber. Pure. Moved out of `verify.ts`
 * unchanged, plus `backsAccomplishment`, which only the analysis report uses.
 */
import type {
	EvidenceFactKind,
	EvidenceFactResult,
	StoredEvidenceFact,
	SummaryValidation,
	ValidationAdjustReason,
} from "../../../../shared/session-summary.js";
import { type RedactionRule, redact } from "../redactor.js";
import { stripInvisibleKeepNewlines } from "../untrusted-text.js";
import { removeNonce } from "./output-schema.js";

/**
 * A ledger fact as verification reads it. `observed` is required: it is what
 * separates a recorded call from a claim, and the ledger's id map carries it.
 */
export interface LedgerFactForVerify {
	kind: EvidenceFactKind;
	at: string | null;
	result?: EvidenceFactResult;
	count?: number;
	validationClass?: string;
	/**
	 * For a command or validation: the ledger printed its text. Absent means not shown,
	 * and a command that was not shown (withheld, over the SQL cap, a patch) backs nothing.
	 */
	shown?: boolean;
	/** For a shown command that is exactly one segment: its verb. Absent for a chain, a pipe, `|| true`, a newline. */
	verb?: string;
	/** With `verb`: the first operands (subcommand first). */
	operands?: readonly string[];
	/** With `verb`: a dry run. */
	dryRun?: boolean;
	/** OBSERVED (the system recorded it) versus CLAIMED (a person or a model said it). */
	observed: boolean;
}

export interface LedgerForVerify {
	ids: ReadonlyMap<string, LedgerFactForVerify>;
	/** What the ledger shows, as shown; the tripwire's evidence for "the session ran this" and "this file exists". */
	recorded: { paths: readonly string[]; commands: readonly string[] };
}

/** Invisible characters, the nonce, then redaction; one line unless `keepNewlines`. */
export function scrubber(nonce: string, rules: RedactionRule[] | undefined) {
	return (text: string, keepNewlines = false): string => {
		const cleaned = redact(removeNonce(stripInvisibleKeepNewlines(text), nonce), rules).text.trim();
		return keepNewlines ? cleaned : cleaned.replace(/\s*\n+\s*/g, " ");
	};
}

/**
 * What backs a claim (ruling R-E): an OBSERVED fact that is a recorded edit that
 * did not fail, or a command or validation whose text the ledger SHOWED and that
 * finished `ok`. A withheld or not-shown command has hidden text, so it supports
 * nothing specific ("not shown" is reachable by padding a command past the SQL
 * cap). A `completed` or `unknown` command, a `tool` entry, a failed entry, and
 * anything CLAIMED back nothing on their own: "the command ran" is not "the
 * claim is true".
 */
export function backsClaim(fact: LedgerFactForVerify): boolean {
	if (!fact.observed) return false;
	switch (fact.kind) {
		case "edit":
			return fact.result !== "failed";
		case "command":
		case "validation":
			return fact.result === "ok" && fact.shown === true;
		default:
			return false;
	}
}

/**
 * What backs an accomplishment in an analysis report: a fact that backs a claim AND is
 * a recorded edit or a validation. A passing `ls` is an observed ok command and backs a
 * summary claim, but it proves no work was done.
 */
export function backsAccomplishment(fact: LedgerFactForVerify): boolean {
	return backsClaim(fact) && (fact.kind === "edit" || fact.kind === "validation");
}

export function storedFact(fact: LedgerFactForVerify): StoredEvidenceFact {
	const out: StoredEvidenceFact = { kind: fact.kind, at: fact.at };
	if (fact.result) out.result = fact.result;
	if (typeof fact.count === "number") out.count = fact.count;
	if (fact.validationClass) out.validationClass = fact.validationClass;
	return out;
}

export const idNumber = (id: string): number => Number(id.slice(1));

export const timeOf = (at: string | null): number => (at ? Date.parse(at) : Number.NaN);

export interface ValidationJudgement {
	result: SummaryValidation["result"];
	reason?: ValidationAdjustReason;
}

/** Every observed `edit` that did not fail and is newer than `than`. */
export function editedAfter(ledger: LedgerForVerify, than: number): boolean {
	if (Number.isNaN(than)) return false;
	for (const fact of ledger.ids.values()) {
		if (fact.kind !== "edit" || !fact.observed || fact.result === "failed") continue;
		if (timeOf(fact.at) > than) return true;
	}
	return false;
}

export function judgeValidation(
	claimed: SummaryValidation["result"],
	cited: LedgerFactForVerify[],
	ledger: LedgerForVerify,
): ValidationJudgement {
	if (claimed !== "passed" && claimed !== "failed") return { result: claimed };
	const validations = cited.filter((f) => f.kind === "validation" && f.observed);
	const anyFailed = validations.some((f) => f.result === "failed");
	if (claimed === "failed") {
		if (anyFailed) return { result: "failed" };
		return {
			result: "unknown",
			reason: validations.length === 0 ? "no_validation_cited" : "not_failed",
		};
	}
	if (validations.length === 0) return { result: "unknown", reason: "no_validation_cited" };
	if (validations.every((f) => f.result === "ok")) {
		const newest = Math.max(...validations.map((f) => timeOf(f.at)));
		if (editedAfter(ledger, newest))
			return { result: "unknown", reason: "edited_after_validation" };
		return { result: "passed" };
	}
	if (anyFailed) {
		const allFailed = validations.every((f) => f.result === "failed");
		return { result: "unknown", reason: allFailed ? "cited_failed" : "mixed" };
	}
	return { result: "unknown", reason: "cited_unknown" };
}
