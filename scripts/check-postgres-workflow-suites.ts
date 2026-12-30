/**
 * Fails when a test suite a fork follow-up track says must run on Postgres is not in the pull-request
 * workflow's `bun test` lists (AGEN-119..123 Track 0). The workflow's `paths:` filter only decides when it
 * runs; what it runs is the explicit lists, and a suite left out of them is silently never run on Postgres.
 *
 * Each track appends its own suites to EXPECTED_SUITES (and to the workflow) in the same change. A listed
 * suite counts as run when a token of a `run:` block equals its path, or is a directory or path prefix of it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WORKFLOW = ".github/workflows/codex-approvals-postgres.yml";

/** Suites that must run on Postgres. Append-only, each entry commented with its ticket (`// AGEN-1xx`). */
export const EXPECTED_SUITES: readonly string[] = [
	// AGEN-122: the fork call row's whitelist, and the two readers whose SQL gains a JSON branch.
	"src/server/services/fork-call-row.test.ts",
	"src/server/services/managed-session-state.test.ts",
	"src/server/services/ai/classifier.test.ts",
	"src/server/services/ai/session-summary/evidence-loader.test.ts",
	"src/server/services/ai/session-summary/ledger.test.ts",
	"src/server/services/session-summary-plans.test.ts",
	// AGEN-119: Stop turn
	"src/server/services/control-actions-claude-interrupt.test.ts",
	"src/server/services/codex-approvals-turn-fence.test.ts",
	"src/server/routes/sessions-interrupt.test.ts",
	// AGEN-123
	"src/server/services/fork-tool-detail.test.ts",
	"src/server/routes/fork-tool-calls.test.ts",
	"src/server/routes/fork-tool-calls-leak.test.ts",
	"src/server/services/retention-service.test.ts",
	"src/server/db/fork-tool-calls-migration.test.ts",
	// AGEN-164: the usage writer, its races, the ingest route and the migration.
	"src/server/services/session-usage.test.ts",
	"src/server/services/session-usage-concurrency.test.ts",
	"src/server/routes/supervisors-usage.test.ts",
	"src/server/routes/ingest-usage.test.ts",
	"src/server/db/session-usage-migration.test.ts",
	"src/server/routes/ingest-usage-latency.test.ts",
	"src/server/routes/ingest-usage-e2e.test.ts",
	"src/server/services/session-usage-access.test.ts",
	"src/server/services/session-usage-aggregate.test.ts",
	"src/server/routes/sessions-usage.test.ts",
	"src/server/routes/supervisors-usage-e2e.test.ts",
	// AGEN-121: an MCP tool call's report, card and answer end to end.
	"src/server/services/claude-mcp-approval-e2e.test.ts",
	// AGEN-120
	"src/server/services/claude-agent-approval-e2e.test.ts",
	// AGEN-140: the control-lock race harness; a Claude Stop's host check moved under it once and CI caught it only after merge.
	"src/server/services/ai/hitl-decision-races.test.ts",
	// AGEN-94: an open approval row keeps a session from being completed (sweep, SessionEnd, replay), and the sweep statement's plan.
	"src/server/services/codex-approvals-sweep-hold.test.ts",
	"src/server/services/codex-approvals-plans.test.ts",
	// AGEN-165: analysis reports (consent, the owner trigger, the run store's slot and quota, retention).
	"src/server/db/analysis-migration.test.ts",
	"src/server/services/ai/analysis/consent.test.ts",
	"src/server/services/ai/analysis/consent.race.test.ts",
	"src/server/services/ai/analysis/owner-trigger.test.ts",
	"src/server/routes/analysis-consent.test.ts",
	"src/server/services/ai/analysis/runs-store.test.ts",
	"src/server/services/ai/analysis/runs-store.invariant.test.ts",
	"src/server/services/ai/analysis/runs-store.concurrency.test.ts",
	"src/server/services/ai/analysis/runs-store.withdrawal.test.ts",
	"src/server/services/ai/analysis/runs-store.capdate.test.ts",
	"src/server/services/ai/analysis/scope.plans.test.ts",
	"src/server/services/ai/analysis/executor.test.ts",
	"src/server/services/ai/analysis/executor-spend.test.ts",
	"src/server/routes/ai-analysis.test.ts",
	"src/server/services/retention-analysis.test.ts",
	// AGEN-166: the daily work log (migration, candidates and day view, scheduler, manual quota, routes, retention).
	"src/server/db/analysis-worklog-migration.test.ts",
	"src/server/services/ai/analysis/worklog.test.ts",
	"src/server/services/ai/analysis/worklog-scheduler.test.ts",
	"src/server/services/ai/analysis/worklog-quota.concurrency.test.ts",
	"src/server/routes/ai-worklog.test.ts",
	"src/server/routes/ai-worklog-edits.test.ts",
	"src/server/routes/worklog-client-flow.test.ts",
	"src/server/services/retention-worklog.test.ts",
	// AGEN-166 editing: the edit tables and the removal of saved edits.
	"src/server/db/worklog-edits-migration.test.ts",
	"src/server/services/retention-worklog-edits.test.ts",
	// AGEN-166 editing: the service, its races on real connections, the draft style and the drift guard.
	"src/server/services/ai/analysis/worklog-edits.test.ts",
	"src/server/services/ai/analysis/worklog-edits.race.test.ts",
	"src/server/services/ai/analysis/worklog-draft-render.test.ts",
	"src/server/services/ai/analysis/worklog-edits.guard.test.ts",
	// AGEN-188: layout reports (migration, the capped write path and its lock, the route and the opt-out).
	"src/server/db/ui-layout-migration.test.ts",
	"src/server/services/ui-layout-reports.test.ts",
	"src/server/services/ui-layout-reports.guard.test.ts",
	"src/server/routes/ui-layout.test.ts",
	// Upgrade path: a database through 0025 with rows gets the reports and work-log migrations and keeps them.
	"src/server/db/analysis-upgrade.test.ts",
	// AGEN-163: the transcript cursor table, its migration and the worker's passes over it.
	"src/server/services/transcript-sync-cursor.test.ts",
	"src/server/services/transcript-sync-path.test.ts",
	"src/server/db/transcript-cursors-migration.test.ts",
	// AGEN-161: auth_sessions.cookie_secure (migration 0023); migrations.test.ts is covered by the src/server/db token.
	"src/server/services/local-auth-session-secure.test.ts",
	"src/server/db/migrations.test.ts",
	// AGEN-183: the file-change reads (two dialect forms of the size test and the queue rule) and their routes.
	"src/server/services/file-changes/reader.test.ts",
	"src/server/services/file-changes/reader.plans.test.ts",
	"src/server/routes/session-file-changes.test.ts",
	"src/server/routes/session-file-changes-e2e.test.tsx",
];

/** Every path-like token of every `run:` block (folded `>-`, literal `|` or one line). */
export function runListTokens(workflow: string): string[] {
	const tokens: string[] = [];
	const lines = workflow.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const match = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i] as string);
		if (!match) continue;
		const indent = (match[1] as string).length;
		const body: string[] = [];
		if ((match[2] as string).replace(/^[>|][-+]?$/, "") !== "") body.push(match[2] as string);
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j] as string;
			if (next.trim() !== "" && next.length - next.trimStart().length <= indent) break;
			body.push(next);
		}
		for (const word of body.join(" ").split(/[\s\\]+/)) {
			if (word.startsWith("src/") || word.startsWith("scripts/") || word.startsWith("packages/")) {
				tokens.push(word);
			}
		}
	}
	return tokens;
}

/**
 * Suite lines of a literal (`run: |`) block that are not part of a `bun test` command: the previous line
 * must end in a backslash. A line after one ending in a pipe or redirect runs as its own shell command
 * (exit 127 in CI) and its suite never runs. Folded (`>-`) blocks are one command and are not checked.
 */
export function orphanSuiteLines(workflow: string): string[] {
	const lines = workflow.split("\n");
	const orphans: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const header = /^(\s*)(?:- )?run:\s*\|[-+]?\s*$/.exec(lines[i] as string);
		if (!header) continue;
		const indent = (header[1] as string).length;
		for (let j = i + 1; j < lines.length; j++) {
			const line = lines[j] as string;
			if (line.trim() !== "" && line.length - line.trimStart().length <= indent) break;
			if (!/^(src|scripts|packages)\/\S+\.test\.ts\b/.test(line.trim())) continue;
			if (!(lines[j - 1] as string).trimEnd().endsWith("\\")) {
				orphans.push(`${j + 1}: ${line.trim()}`);
			}
		}
	}
	return orphans;
}

/** The expected suites the lists do not cover, and the ones that are not files in the tree. */
export function missingSuites(
	workflow: string,
	expected: readonly string[],
	exists: (path: string) => boolean,
): { notInWorkflow: string[]; notOnDisk: string[] } {
	const tokens = runListTokens(workflow);
	const notInWorkflow = expected.filter(
		(suite) => !tokens.some((token) => suite === token || suite.startsWith(token)),
	);
	const notOnDisk = expected.filter((suite) => !exists(suite));
	return { notInWorkflow, notOnDisk };
}

if (import.meta.main) {
	const workflow = readFileSync(join(ROOT, WORKFLOW), "utf8");
	const { notInWorkflow, notOnDisk } = missingSuites(workflow, EXPECTED_SUITES, (p) =>
		existsSync(join(ROOT, p)),
	);
	for (const suite of notInWorkflow) {
		console.error(`[postgres-suites] ${suite} is not in ${WORKFLOW}'s run lists`);
	}
	const orphans = orphanSuiteLines(workflow);
	for (const line of orphans) {
		console.error(`[postgres-suites] line ${line} is not a continuation of a bun test command`);
	}
	for (const suite of notOnDisk) console.error(`[postgres-suites] ${suite} does not exist`);
	if (notInWorkflow.length > 0 || notOnDisk.length > 0 || orphans.length > 0) process.exit(1);
	console.log(
		`[postgres-suites] ${EXPECTED_SUITES.length} expected suites, all in the workflow's run lists`,
	);
}
