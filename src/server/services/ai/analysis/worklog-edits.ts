/**
 * Saved versions of a day's work log (AGEN-166): the only writer of `analysis_worklog_edits` and
 * `analysis_worklog_standing`, apart from the two deletes that follow a run's content (`purgeRunInTx` and
 * retention). An edit belongs to one finished run and shares its consent, purge and retention.
 *
 *  - Lock order is run, then standing, here and in the purge. On Postgres the run is locked `FOR UPDATE`, so a
 *    save either commits before a purge (which then deletes its edit) or waits and sees the run purged.
 *  - Two tabs are settled by compare-and-swap on the standing row's random token, which is new after every
 *    success and never used twice.
 *  - Version numbers come from a counter on the run that only goes up, so a number names one text for good.
 *
 * The text is a person's own words and is stored as typed. No log line or error here may carry it; a database
 * error carries bound parameters in its message, so a caller that writes must not log one.
 *
 * Callers must have judged the person first, and never pass another person's subject.
 */
import { and, between, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
	WORKLOG_EDITS_PER_RUN,
	WORKLOG_EDIT_MAX_CHARS,
} from "../../../../shared/analysis-worklog.js";
import { config } from "../../../config.js";
import { getDb } from "../../../db/client.js";
import {
	aiAnalysisRunSessions,
	aiAnalysisRuns,
	analysisWorklogEdits,
	analysisWorklogStanding,
} from "../../../db/schema/index.js";
import { withTransaction } from "../../../db/with-transaction.js";
import { wellFormedText } from "../../storage-text.js";
import {
	type RunViewer,
	consentLost,
	hiddenExpression,
	ownersOf,
	ownsRun,
	runVisibility,
} from "./runs-store.js";
import { WorklogError } from "./worklog-error.js";

interface Seams {
	/** A save or choice holds the run's lock and has passed every check; nothing is written yet. */
	afterChecks?: () => Promise<void>;
	/** The caller judged the run visible and is about to read an edit's text. */
	beforeTextRead?: () => Promise<void>;
	/** A write committed and nothing has been reread. */
	afterCommit?: () => Promise<void>;
}

let seams: Seams = {};

export function _setWorklogEditSeamsForTest(next: Seams | null): void {
	seams = next ?? {};
}

interface DayKey {
	subject: string;
	date: string;
}

export interface SaveEditInput extends DayKey {
	runId: string;
	baseToken: string | null;
	text: string;
	viewer: RunViewer;
	now?: Date;
}

export interface ChooseVersionInput extends DayKey {
	runId: string;
	/** Null chooses the generated log. */
	editId: string | null;
	baseToken: string | null;
	viewer: RunViewer;
	now?: Date;
}

export interface DeleteEditInput extends DayKey {
	editId: string;
	baseToken: string | null;
	now?: Date;
}

export interface Standing {
	runId: string;
	editId: string | null;
	token: string;
	/** The row names an edit that isn't there. It can't happen by design; readers show a tombstone. */
	editMissing: boolean;
}

export interface EditMeta {
	id: string;
	runId: string;
	version: number;
	createdAt: string;
}

export interface EditRow {
	id: string;
	version: number;
	text: string;
	savedAt: string;
}

/** The run, if it is this person's work-log run for this date, locked until the transaction ends. */
async function lockRun(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	key: DayKey & { runId: string },
) {
	const read = tx
		.select({
			id: aiAnalysisRuns.id,
			status: aiAnalysisRuns.status,
			noSessions: aiAnalysisRuns.noSessions,
			report: aiAnalysisRuns.report,
			purgedAt: aiAnalysisRuns.purgedAt,
			requestedByUserId: aiAnalysisRuns.requestedByUserId,
			requestedByKeyId: aiAnalysisRuns.requestedByKeyId,
		})
		.from(aiAnalysisRuns)
		.where(
			and(
				eq(aiAnalysisRuns.id, key.runId),
				eq(aiAnalysisRuns.subject, key.subject),
				eq(aiAnalysisRuns.kind, "worklog"),
				eq(aiAnalysisRuns.worklogDate, key.date),
			),
		)
		.limit(1);
	const [row] = await (config.dialect === "postgres" ? read.for("update") : read);
	return row;
}

/** Locks the run and refuses unless this viewer can see its log right now, judged in this transaction. */
async function requireReadableRun(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	key: DayKey & { runId: string; viewer: RunViewer },
): Promise<void> {
	const run = await lockRun(tx, key);
	if (!run || run.status !== "succeeded" || run.noSessions || !ownsRun(key.viewer, run)) {
		throw new WorklogError("worklog_version_not_found");
	}
	if (run.purgedAt !== null) throw new WorklogError("worklog_version_gone");
	if (run.report === null) throw new WorklogError("worklog_version_not_found");
	if (await consentLost(tx, key.runId)) throw new WorklogError("worklog_version_gone");
	const links: Array<{ sessionId: string }> = await tx
		.select({ sessionId: aiAnalysisRunSessions.sessionId })
		.from(aiAnalysisRunSessions)
		.where(eq(aiAnalysisRunSessions.runId, key.runId));
	const sessionIds = links.map((l) => l.sessionId);
	const visibility = runVisibility(
		{ purgedAt: run.purgedAt, hidden: false, sessionIds },
		key.viewer,
		await ownersOf(sessionIds, tx),
	);
	if (visibility !== "run") throw new WorklogError("worklog_version_gone");
	await seams.afterChecks?.();
}

/** Compare-and-swap on the date's standing row; returns the new token. */
async function swapStanding(
	// biome-ignore lint/suspicious/noExplicitAny: dialect-portable transaction handle
	tx: any,
	input: DayKey & { runId: string; editId: string | null; baseToken: string | null; now?: Date },
): Promise<string> {
	const token = crypto.randomUUID();
	const next = {
		runId: input.runId,
		editId: input.editId,
		token,
		updatedAt: (input.now ?? new Date()).toISOString(),
	};
	const written =
		input.baseToken === null
			? await tx
					.insert(analysisWorklogStanding)
					.values({ subject: input.subject, worklogDate: input.date, ...next })
					.onConflictDoNothing()
					.returning({ token: analysisWorklogStanding.token })
			: await tx
					.update(analysisWorklogStanding)
					.set(next)
					.where(
						and(
							eq(analysisWorklogStanding.subject, input.subject),
							eq(analysisWorklogStanding.worklogDate, input.date),
							eq(analysisWorklogStanding.token, input.baseToken),
						),
					)
					.returning({ token: analysisWorklogStanding.token });
	if (written.length === 0) throw new WorklogError("worklog_version_conflict");
	return token;
}

async function committed<T>(write: Promise<T>): Promise<T> {
	const result = await write;
	await seams.afterCommit?.();
	return result;
}

/** Saves a new version and puts it in use. A throw leaves nothing written. */
export async function saveWorklogEdit(
	input: SaveEditInput,
): Promise<{ editId: string; version: number; token: string; prunedEditId: string | null }> {
	if (input.text.length > WORKLOG_EDIT_MAX_CHARS) {
		throw new WorklogError("worklog_text_too_long");
	}
	const body = wellFormedText(input.text.replace(/\r\n/g, "\n"));
	const editId = crypto.randomUUID();
	const write = withTransaction(async (tx) => {
		await requireReadableRun(tx, input);
		const token = await swapStanding(tx, { ...input, editId });
		const [counter] = await tx
			.update(aiAnalysisRuns)
			.set({ lastEditVersion: sql`${aiAnalysisRuns.lastEditVersion} + 1` })
			.where(eq(aiAnalysisRuns.id, input.runId))
			.returning({ version: aiAnalysisRuns.lastEditVersion });
		const version = Number(counter?.version);
		await tx.insert(analysisWorklogEdits).values({
			id: editId,
			runId: input.runId,
			version,
			body,
			createdAt: (input.now ?? new Date()).toISOString(),
		});
		const kept: Array<{ id: string }> = await tx
			.select({ id: analysisWorklogEdits.id })
			.from(analysisWorklogEdits)
			.where(eq(analysisWorklogEdits.runId, input.runId))
			.orderBy(desc(analysisWorklogEdits.version));
		const over = kept.slice(WORKLOG_EDITS_PER_RUN).map((e) => e.id);
		if (over.length > 0) {
			await tx.delete(analysisWorklogEdits).where(inArray(analysisWorklogEdits.id, over));
		}
		return { editId, version, token, prunedEditId: over[0] ?? null };
	});
	return committed(write);
}

/** Puts an existing version in use: one of the run's edits, or its generated log. */
export async function chooseWorklogVersion(input: ChooseVersionInput): Promise<{ token: string }> {
	const write = withTransaction(async (tx) => {
		await requireReadableRun(tx, input);
		if (input.editId !== null) {
			const [edit] = await tx
				.select({ id: analysisWorklogEdits.id })
				.from(analysisWorklogEdits)
				.where(
					and(
						eq(analysisWorklogEdits.id, input.editId),
						eq(analysisWorklogEdits.runId, input.runId),
					),
				)
				.limit(1);
			if (!edit) throw new WorklogError("worklog_version_not_found");
		}
		return { token: await swapStanding(tx, input) };
	});
	return committed(write);
}

/**
 * Removes one saved version for good. No consent or visibility check: deleting is always the safe direction.
 * Deleting the version in use puts that run's generated log in use. `token` stays null when there was no
 * standing row, so that a deletion never pins anything.
 */
export async function deleteWorklogEdit(
	input: DeleteEditInput,
): Promise<{ runId: string; version: number; token: string | null; wasInUse: boolean }> {
	const write = withTransaction(async (tx) => {
		const [found] = await tx
			.select({ runId: analysisWorklogEdits.runId })
			.from(analysisWorklogEdits)
			.innerJoin(aiAnalysisRuns, eq(aiAnalysisRuns.id, analysisWorklogEdits.runId))
			.where(
				and(
					eq(analysisWorklogEdits.id, input.editId),
					eq(aiAnalysisRuns.subject, input.subject),
					eq(aiAnalysisRuns.kind, "worklog"),
					eq(aiAnalysisRuns.worklogDate, input.date),
				),
			)
			.limit(1);
		if (!found) throw new WorklogError("worklog_version_not_found");
		const runId: string = found.runId;
		await lockRun(tx, { ...input, runId });
		const thisEdit = eq(analysisWorklogEdits.id, input.editId);
		const [edit] = await tx
			.select({ version: analysisWorklogEdits.version })
			.from(analysisWorklogEdits)
			.where(thisEdit)
			.limit(1);
		if (!edit) throw new WorklogError("worklog_version_not_found");
		const thisDay = and(
			eq(analysisWorklogStanding.subject, input.subject),
			eq(analysisWorklogStanding.worklogDate, input.date),
		);
		const [standing] = await tx
			.select({ editId: analysisWorklogStanding.editId })
			.from(analysisWorklogStanding)
			.where(thisDay)
			.limit(1);
		let token: string | null = null;
		if (input.baseToken !== null) {
			token = crypto.randomUUID();
			const swapped = await tx
				.update(analysisWorklogStanding)
				.set({
					token,
					editId: sql`CASE WHEN ${analysisWorklogStanding.editId} = ${input.editId} THEN NULL ELSE ${analysisWorklogStanding.editId} END`,
					updatedAt: (input.now ?? new Date()).toISOString(),
				})
				.where(and(thisDay, eq(analysisWorklogStanding.token, input.baseToken)))
				.returning({ token: analysisWorklogStanding.token });
			if (swapped.length === 0) throw new WorklogError("worklog_version_conflict");
		} else if (standing) {
			throw new WorklogError("worklog_version_conflict");
		}
		await tx.delete(analysisWorklogEdits).where(thisEdit);
		return {
			runId,
			version: Number(edit.version),
			token,
			wasInUse: standing?.editId === input.editId,
		};
	});
	return committed(write);
}

/** The chosen version of each date in `[from, to]`, by date. */
export async function readStanding(
	subject: string,
	from: string,
	to: string,
): Promise<Map<string, Standing>> {
	const rows = await getDb()
		.select({
			date: analysisWorklogStanding.worklogDate,
			runId: analysisWorklogStanding.runId,
			editId: analysisWorklogStanding.editId,
			token: analysisWorklogStanding.token,
			found: analysisWorklogEdits.id,
		})
		.from(analysisWorklogStanding)
		.leftJoin(
			analysisWorklogEdits,
			and(
				eq(analysisWorklogEdits.id, analysisWorklogStanding.editId),
				eq(analysisWorklogEdits.runId, analysisWorklogStanding.runId),
			),
		)
		.where(
			and(
				eq(analysisWorklogStanding.subject, subject),
				between(analysisWorklogStanding.worklogDate, from, to),
			),
		);
	return new Map(
		rows.map((r) => [
			r.date,
			{
				runId: r.runId,
				editId: r.editId,
				token: r.token,
				editMissing: r.editId !== null && r.found === null,
			},
		]),
	);
}

/** The saved versions of these runs, newest first; never the text. */
export async function listEdits(runIds: readonly string[]): Promise<EditMeta[]> {
	if (runIds.length === 0) return [];
	return getDb()
		.select({
			id: analysisWorklogEdits.id,
			runId: analysisWorklogEdits.runId,
			version: analysisWorklogEdits.version,
			createdAt: analysisWorklogEdits.createdAt,
		})
		.from(analysisWorklogEdits)
		.where(inArray(analysisWorklogEdits.runId, [...runIds]))
		.orderBy(desc(analysisWorklogEdits.version));
}

/**
 * The only read of an edit's text. The consent and purge condition is part of the same statement, so a change
 * landing after the caller's check can't let the text out. Null also when the edit is gone.
 */
export async function readVisibleEdit(runId: string, editId: string): Promise<EditRow | null> {
	await seams.beforeTextRead?.();
	const [row] = await getDb()
		.select({
			id: analysisWorklogEdits.id,
			version: analysisWorklogEdits.version,
			text: analysisWorklogEdits.body,
			savedAt: analysisWorklogEdits.createdAt,
		})
		.from(analysisWorklogEdits)
		.innerJoin(aiAnalysisRuns, eq(aiAnalysisRuns.id, analysisWorklogEdits.runId))
		.where(
			and(
				eq(analysisWorklogEdits.id, editId),
				eq(analysisWorklogEdits.runId, runId),
				isNull(aiAnalysisRuns.purgedAt),
				sql`NOT ${hiddenExpression}`,
			),
		)
		.limit(1);
	return row ?? null;
}
