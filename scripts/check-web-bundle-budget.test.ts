/** AGEN-69 phase 8b: the web bundle budget check, and its self-test with a shrunk threshold. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BUDGETS,
	DIALOG_MARKERS,
	HEADROOM,
	checkBudget,
	dialogLeaks,
} from "./check-web-bundle-budget.js";

describe("checkBudget", () => {
	const budgets = [
		{ chunk: "A", maxGzip: 1000, measured: 900 },
		{ chunk: "B", maxGzip: 500, measured: 450 },
	];

	test("passes at or under every limit", () => {
		const findings = checkBudget({ A: 1000, B: 10 }, budgets);
		expect(findings.map((f) => f.ok)).toEqual([true, true]);
	});

	test("fails a chunk over its limit, and a chunk that is missing", () => {
		expect(checkBudget({ A: 1001, B: 10 }, budgets)[0]).toMatchObject({ chunk: "A", ok: false });
		expect(checkBudget({ A: 10 }, budgets)[1]).toMatchObject({ chunk: "B", gzip: null, ok: false });
	});

	test("self-test: a shrunk threshold fails what passed before", () => {
		const sizes = { A: 900, B: 400 };
		expect(checkBudget(sizes, budgets).every((f) => f.ok)).toBe(true);
		expect(checkBudget(sizes, budgets, 0.5).some((f) => !f.ok)).toBe(true);
	});

	test("the real budgets name the page, the lazy panel, the dashboard and the entry chunk", () => {
		expect(BUDGETS.map((b) => b.chunk)).toEqual([
			"SessionDetailPage",
			"SessionSummaryTab",
			"SessionChangesTab",
			"CodexApprovalCard",
			"SessionTakeoverCard",
			"DashboardPage",
			"FinishedWork",
			"index",
			"SetupPage",
			"OpenCodePluginFiles",
			"NewSessionDialog",
			"FirstRunLaunchOffer",
			"SessionUsagePanel",
			"UsageOverview",
			"AnalysisPage",
			"LayoutSwitch",
			"layoutBoot",
			"Tabs",
			"CurrentSessionHeader",
			"FailureSummary",
			"OpenSessionsRow",
			"LayoutIntroBanner",
			"layoutIntro",
			"SessionListChrome",
			"SessionTreePanel",
			"SessionListModeToggle",
			"SettingsIndex",
			"PageShell",
		]);
		for (const b of BUDGETS) expect(b.maxGzip).toBeGreaterThan(0);
	});
});

describe("CodexApprovalCard (AGEN-87)", () => {
	const row = BUDGETS.find((b) => b.chunk === "CodexApprovalCard");

	test("the card is a lazy chunk with a row of its own", () => {
		expect(row).toBeDefined();
		expect(row?.maxGzip).toBeGreaterThan(0);
	});

	test("the entry chunk and the session page are held at their limits (index 125,500 for the session-list report (125,407 measured); 125,400 for AGEN-188 phase 4 (the list's store and feeds, the grouped nav, the last-layout hint: measured 125,112; 125,129 after AGEN-188 phase 4b, the two new lazy chunks' names in the preload map), 124,100 for AGEN-188 phase 3: the intro strip's slot and the store flag measured 123,839 on 123,674 (AGEN-155 phase 3: the update store, sync, badge, notices and their copy took it from 119,678); session page 41,700 after AGEN-188 phase 2 (the layout seam and failure summary boundary): 41,337 measured, 40,770 before; see the budget file)", () => {
		const index = BUDGETS.find((b) => b.chunk === "index");
		const page = BUDGETS.find((b) => b.chunk === "SessionDetailPage");
		expect(index?.measured as number).toBeLessThanOrEqual(125_407);
		expect(index?.maxGzip as number).toBeLessThanOrEqual(125_500);
		expect(page?.maxGzip as number).toBeLessThanOrEqual(41_800);
	});

	test("the take-over card is a lazy chunk with a row of its own (AGEN-115); its limit rose to 6,700 and then 6,950 for AGEN-117 P6's dialog, machine-list copy and the review's fixes, and 8,200 for AGEN-120/121's opt-in options and consent copy", () => {
		const takeover = BUDGETS.find((b) => b.chunk === "SessionTakeoverCard");
		expect(takeover?.maxGzip).toBe(8_200);
	});

	test("the card's own limit rose four times: to 12,000 for the AGEN-87 phase 6 review, to 13,600 for AGEN-117 P4 (the Claude request kinds, copy, peer notice and focus rule), and to 13,700 for AGEN-117 P6 (the focus plan and the notice, split out to be tested without a DOM), and to 15,300 for AGEN-120/121 (the mcp and agent request kinds), and no further", () => {
		expect(row?.maxGzip).toBe(15_300);
		expect(row?.measured as number).toBeLessThanOrEqual(15_022);
	});
});

describe("T-6 main(), run as a script against a fixture build", () => {
	const SCRATCH = mkdtempSync(join(tmpdir(), "agentpulse-budget-"));
	afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));
	function fixture(extra: Record<string, string> = {}): string {
		const dir = mkdtempSync(join(SCRATCH, "budget-fixture-"));
		for (const b of BUDGETS)
			writeFileSync(
				join(dir, `${b.chunk}-abc123XY.js`),
				`export const x = ${JSON.stringify(b.chunk)};`,
			);
		for (const [name, text] of Object.entries(extra)) writeFileSync(join(dir, name), text);
		return dir;
	}
	async function run(...args: string[]) {
		const p = Bun.spawn(["bun", "scripts/check-web-bundle-budget.ts", ...args], {
			cwd: join(import.meta.dir, ".."),
			stdout: "pipe",
			stderr: "pipe",
		});
		return {
			code: await p.exited,
			out: await new Response(p.stdout).text(),
			err: await new Response(p.stderr).text(),
		};
	}

	test("a small build passes (exit 0)", async () => {
		const r = await run("--dir", fixture());
		expect(r.code).toBe(0);
		expect(r.out).toContain("ok   SessionDetailPage");
	});

	test("--scale shrinks every limit: a small build still fails at a tiny scale (exit 1)", async () => {
		expect((await run("--dir", fixture(), "--scale", "0.0001")).code).toBe(1);
	});

	test("a chunk over its limit fails (exit 1)", async () => {
		const big = Array.from({ length: 60000 }, (_, i) => `${i}-${Math.random()}`).join(",");
		const dir = fixture({
			"SessionSummaryTab-zzzzzz99.js": `export default [${JSON.stringify(big)}]`,
		});
		const r = await run("--dir", dir);
		expect(r.code).toBe(1);
		expect(r.out).toContain("FAIL");
	});

	test("a chunk carrying zod fails (exit 1)", async () => {
		const r = await run("--dir", fixture({ "other-qqqqqq11.js": "throw new ZodError()" }));
		expect(r.code).toBe(1);
		expect(r.out).toContain("zod");
	});

	test("a missing directory is exit 2, and a missing chunk is exit 1", async () => {
		expect((await run("--dir", "/nonexistent-dir-for-budget")).code).toBe(2);
		const dir = mkdtempSync(join(SCRATCH, "budget-empty-"));
		writeFileSync(join(dir, "unrelated-abcdef.js"), "1");
		expect((await run("--dir", dir)).code).toBe(1);
	});

	test("every limit is at most the measured size plus the stated headroom", () => {
		expect(HEADROOM).toBe(0.1);
		for (const b of BUDGETS) {
			expect(b.maxGzip, b.chunk).toBeGreaterThanOrEqual(b.measured);
			expect(b.maxGzip, b.chunk).toBeLessThanOrEqual(Math.ceil(b.measured * (1 + HEADROOM)));
		}
	});
});

describe("the New session dialog stays lazy (AGEN-162)", () => {
	const marker = DIALOG_MARKERS[0] as string;

	test("a marker in the entry or dashboard chunk is a leak; the dialog's own chunk is not", () => {
		expect(dialogLeaks({ index: `x ${marker} y`, DashboardPage: "ok" })).toEqual(["index"]);
		expect(dialogLeaks({ index: "ok", DashboardPage: marker })).toEqual(["DashboardPage"]);
		expect(dialogLeaks({ index: "ok", DashboardPage: "ok", NewSessionDialog: marker })).toEqual([]);
	});

	test("the real marker is a sentence the dialog renders", () => {
		const dialog = readFileSync(
			join(import.meta.dir, "..", "src", "web", "components", "NewSessionDialog.tsx"),
			"utf8",
		);
		expect(dialog).toContain(marker);
	});
});
