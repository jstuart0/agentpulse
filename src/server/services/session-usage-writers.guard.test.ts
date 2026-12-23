/**
 * Who may touch the usage tables (AGEN-164): `session_usage` is written only by services/session-usage.ts, the
 * receipts table also by the retention prune, and no list, DTO or broadcast builder reads usage (the route
 * attaches it with the viewer's actor, so a row can never leave the server unfiltered).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../..");
function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
	}
	return out;
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p), text: readFileSync(p, "utf8") }));
const using = (re: RegExp) => files.filter((f) => re.test(f.text)).map((f) => f.rel);

describe("usage table access", () => {
	test("sessionUsage is referenced only by the schema, the writer service and the test helpers", () => {
		const allowed = [/^server\/db\//, /^server\/services\/session-usage\.ts$/];
		const offenders = using(/(?<!["'])\bsessionUsage\b(?!["'])/).filter(
			(f) => !allowed.some((a) => a.test(f)),
		);
		expect(offenders).toEqual([]);
	});
	test("sessionUsageRuns is referenced only by the schema, the writer and the retention prune", () => {
		const allowed = [
			/^server\/db\//,
			/^server\/services\/session-usage\.ts$/,
			/^server\/services\/retention-service\.ts$/,
		];
		const offenders = using(/\bsessionUsageRuns\b/).filter((f) => !allowed.some((a) => a.test(f)));
		expect(offenders).toEqual([]);
	});
	test("raw SQL against the table is in the writer service alone", () => {
		const offenders = using(/\b(?:FROM|INTO|UPDATE|JOIN)\s+session_usage\b/i).filter(
			(f) => !/^server\/(db\/|services\/session-usage)/.test(f),
		);
		expect(offenders).toEqual([]);
	});
});

describe("enrichment stays at the route", () => {
	test("only routes/sessions.ts and the writer service call attachUsage, usageSummariesFor or usageDetailFor", () => {
		const offenders = using(/\b(?:usage(?:Summaries|Detail)For|attachUsage)\b/).filter(
			(f) => !/^server\/(routes\/sessions\.ts$|services\/session-usage\.ts$)/.test(f),
		);
		expect(offenders).toEqual([]);
	});
	test("the shared DTO builder, the notifier and the WebSocket never mention usage", () => {
		for (const rel of ["server/services/session-detail.ts", "server/services/notifier.ts"]) {
			const f = files.find((x) => x.rel === rel);
			if (f) expect(/\busage(?:Summaries|Detail)For\b|session_usage/.test(f.text)).toBe(false);
		}
		const ws = files.filter((f) => f.rel.startsWith("server/ws/"));
		expect(ws.filter((f) => /session_usage|usageSummariesFor/.test(f.text))).toEqual([]);
	});
});

describe("senders", () => {
	test("the usage route path appears in one sender, the route and the edge config", () => {
		const offenders = using(/hooks\/usage/).filter(
			(f) =>
				!/^(server\/routes\/ingest\.ts|server\/services\/session-usage|supervisor\/services\/(codex-usage-sender|usage-lane)\.ts|server\/auth\/|shared\/)/.test(
					f,
				),
		);
		expect(offenders).toEqual([]);
	});
});
