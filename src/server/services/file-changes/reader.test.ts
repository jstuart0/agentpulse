/**
 * AGEN-183: the file-change reader against a real database, on either dialect: the cursor rule, the walk,
 * the statement count, the queue, the budgets and the result rules. Nothing is mocked.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import "../../db/__test_db.js";
import type { FileChangeIndex } from "../../../shared/file-changes.js";
import { describePostgresOnly, describeSqliteOnly } from "../../test-utils/backend.js";

const { getDb, initializeDatabase } = await import("../../db/client.js");
const { executeRows } = await import("../../db/sql-helpers.js");
const { events } = await import("../../db/schema/index.js");
const { runInOwnTurn } = await import("../../util/own-turn.js");
const { loadEvidence } = await import("../ai/session-summary/evidence-loader.js");
const F = await import("../../test-utils/file-changes-fixtures.js");
const { FILE_CHANGE_LIMITS, readFileChangeDetail, readFileChangeIndex } = await import(
	"./reader.js"
);

beforeAll(async () => {
	await initializeDatabase();
});
afterAll(async () => {
	await F.removeSeeded();
}, 120_000);

type Limits = Partial<typeof FILE_CHANGE_LIMITS>;

async function read(sessionId: string, beforeId?: number, limits?: Limits) {
	const index = await readFileChangeIndex(sessionId, beforeId, { limits });
	if (!index) throw new Error("no session");
	return index;
}

const promptIds = (index: FileChangeIndex) => index.prompts.map((p) => p.eventId);
const editIds = (index: FileChangeIndex) => index.edits.map((e) => e.eventId);
const allIds = (index: FileChangeIndex) =>
	[...promptIds(index), ...editIds(index)].sort((a, b) => a - b);

async function seeded(rows: Parameters<typeof F.seed>[1], agentType?: string) {
	const sessionId = await F.newSession(agentType);
	return { sessionId, ids: await F.seed(sessionId, rows) };
}

/** An edit whose input is exactly 200 bytes of JSON. */
const sizedEdit = () =>
	F.toolRow(
		"Write",
		F.inputOfBytes(200, (n) => "x".repeat(n)),
	);
const SMALL: Limits = { window: 10, rows: 6, batch: 2, editBytes: 400, pageBytes: 500 };

describe("the cursor", () => {
	test("a window that reaches the start of the log gives no next page", async () => {
		const { sessionId, ids } = await seeded([F.promptRow(), F.editRow(), F.noiseRow()]);
		const page = await read(sessionId, undefined, SMALL);
		expect(page.nextBeforeId).toBeNull();
		expect(allIds(page)).toEqual([ids[0], ids[1]]);
	});

	test("a full window under the row cap stops at its lowest id", async () => {
		const { sessionId, ids } = await seeded([F.editRow(), F.editRow(), F.noiseRow(), F.editRow()]);
		const page = await read(sessionId, undefined, { window: 3, rows: 6 });
		expect(page.nextBeforeId).toBe(ids[1]);
		expect(editIds(page)).toEqual([ids[1], ids[3]]);
		const older = await read(sessionId, page.nextBeforeId as number, { window: 3, rows: 6 });
		expect(older.nextBeforeId).toBeNull();
		expect(editIds(older)).toEqual([ids[0]]);
	});

	test("the row cap stops at the lowest picked id", async () => {
		const { sessionId, ids } = await seeded([F.editRow(), F.editRow(), F.editRow(), F.editRow()]);
		const page = await read(sessionId, undefined, { window: 10, rows: 3 });
		expect(page.nextBeforeId).toBe(ids[1]);
		expect(editIds(page)).toEqual(ids.slice(1));
	});

	test("an edit that does not fit stops at its id plus one, and rows below are dropped", async () => {
		const { sessionId, ids } = await seeded([
			F.promptRow(),
			sizedEdit(),
			F.promptRow(),
			sizedEdit(),
			sizedEdit(),
		]);
		// 500 bytes hold two 200-byte inputs; the third, the oldest, does not fit.
		const page = await read(sessionId, undefined, { ...SMALL, rows: 20 });
		expect(page.nextBeforeId).toBe((ids[1] as number) + 1);
		expect(allIds(page)).toEqual(ids.slice(2));
		const older = await read(sessionId, page.nextBeforeId as number, SMALL);
		expect(allIds(older)).toEqual(ids.slice(0, 2));
		expect(older.nextBeforeId).toBeNull();
	});

	test("with the row cap and the byte cut together, the higher floor wins", async () => {
		const { sessionId, ids } = await seeded([
			sizedEdit(),
			sizedEdit(),
			sizedEdit(),
			sizedEdit(),
			sizedEdit(),
		]);
		// The cap alone would give ids[1]; the third newest edit, ids[2], does not fit.
		const page = await read(sessionId, undefined, { ...SMALL, rows: 4 });
		expect(page.nextBeforeId).toBe((ids[2] as number) + 1);
		expect(editIds(page)).toEqual(ids.slice(3));
	});

	test("a capped window that holds only prompts ends the page", async () => {
		const { sessionId, ids } = await seeded([
			F.editRow(),
			F.promptRow(),
			F.promptRow(),
			F.promptRow(),
		]);
		const { result: page, statements } = await F.captureStatements(() =>
			read(sessionId, undefined, { window: 10, rows: 3 }),
		);
		expect(page.nextBeforeId).toBe(ids[1]);
		expect(promptIds(page)).toEqual(ids.slice(1));
		expect(page.edits).toEqual([]);
		expect(statements).toHaveLength(2);
	});

	test("full windows with no edit are followed, at most three of them", async () => {
		const rows = [F.editRow(), ...Array.from({ length: 12 }, () => F.noiseRow()), F.promptRow()];
		const { sessionId, ids } = await seeded(rows);
		const page = await read(sessionId, undefined, { window: 3, rows: 6 });
		// Three windows of three ids from the top.
		expect(page.nextBeforeId).toBe(ids[ids.length - 9]);
		expect(promptIds(page)).toEqual([ids[ids.length - 1]]);
		expect(page.edits).toEqual([]);
	});

	test("seeded walks return exactly the seeded rows, each once, in order", async () => {
		let state = 20261229;
		const random = (n: number) => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return Math.floor((state / 2147483648) * n);
		};
		let logs = 0;
		let cappedPromptPages = 0;
		let combinedStops = 0;
		for (let log = 0; log < 120; log++) {
			const promptHeavy = log % 3 === 0;
			const editHeavy = log % 3 === 1;
			const rows = Array.from({ length: 5 + random(36) }, () => {
				const kind = random(10);
				if (kind < (promptHeavy ? 7 : 2)) return F.promptRow();
				if (kind < (editHeavy ? 9 : 5)) {
					// Some inputs are over the per-edit limit: listed, and free of the budget.
					return F.toolRow(
						"Write",
						F.inputOfBytes(60 + random(440), (n) => "x".repeat(n)),
					);
				}
				if (kind === 9) return F.editRow({ eventType: "PostToolUseFailure" });
				return F.noiseRow();
			});
			const { sessionId, ids } = await seeded(rows);
			const limits = {
				window: 3 + random(10),
				rows: 2 + random(7),
				batch: 1 + random(3),
				editBytes: 400,
				pageBytes: 400 + random(800),
			};
			const expected = ids.filter((_, i) => rows[i]?.toolName !== "Read");
			const isPicked = new Set(expected);
			const walked: number[] = [];
			let beforeId: number | undefined;
			for (let pages = 0; ; pages++) {
				expect(pages).toBeLessThan(100);
				const page = await read(sessionId, beforeId, limits);
				walked.unshift(...allIds(page));
				// Listed is not enough: an applied edit on a page has been read.
				for (const edit of page.edits) {
					expect(edit.content !== null, `edit ${edit.eventId}`).toBe(edit.result === "applied");
				}
				const next = page.nextBeforeId;
				const window = ids.filter((id) => id < (beforeId ?? Number.MAX_SAFE_INTEGER));
				const inWindow = window.slice(-limits.window).filter((id) => isPicked.has(id));
				if (inWindow.length >= limits.rows) {
					if (page.edits.length === 0) cappedPromptPages++;
					const cut = next === null ? -1 : ids.indexOf(next - 1);
					const cutRow = rows[cut];
					if (cutRow?.toolName === "Write" && next !== null && !allIds(page).includes(next - 1)) {
						combinedStops++;
					}
				}
				if (next === null) break;
				expect(next).toBeLessThan(beforeId ?? Number.MAX_SAFE_INTEGER);
				for (const id of allIds(page)) expect(id).toBeGreaterThanOrEqual(next);
				beforeId = next;
			}
			expect(walked, `log ${log} ${JSON.stringify(limits)}`).toEqual(expected);
			logs++;
		}
		console.log(
			`[walk] logs=${logs} cappedPromptPages=${cappedPromptPages} combinedStops=${combinedStops}`,
		);
		expect(logs).toBe(120);
		expect(cappedPromptPages).toBeGreaterThan(0);
		expect(combinedStops).toBeGreaterThan(0);
	}, 120_000);
});

describe("statements and the queue", () => {
	test("the worst case issues exactly 14 statements", async () => {
		const sessionId = await F.newSession();
		await F.seed(sessionId, [F.noiseRow()]);
		await F.seed(
			sessionId,
			Array.from({ length: 200 }, () => F.editRow()),
		);
		await F.seed(
			sessionId,
			Array.from({ length: 10_000 }, () => F.noiseRow()),
		);
		const { result, statements } = await F.captureStatements(() => read(sessionId));
		expect(result.edits).toHaveLength(200);
		expect(statements).toHaveLength(14);
		expect(statements.filter((s) => /WITH sized/.test(s.text))).toHaveLength(10);
		const { statements: detail } = await F.captureStatements(() =>
			readFileChangeDetail(sessionId, editIds(result).slice(0, 20)),
		);
		expect(detail).toHaveLength(2);
	}, 120_000);

	describeSqliteOnly("on SQLite", () => {
		test("five index reads leave a summary load its turns", async () => {
			const rows = [F.promptRow(), ...Array.from({ length: 60 }, () => F.editRow())];
			const { sessionId } = await seeded(rows);
			const other = await seeded(rows);
			const { result, statements } = await F.captureStatements(() =>
				Promise.all([
					...Array.from({ length: 5 }, () => read(sessionId)),
					loadEvidence(other.sessionId),
				]),
			);
			for (const index of result.slice(0, 5)) {
				expect((index as FileChangeIndex).edits).toHaveLength(60);
			}
			expect((result[5] as Awaited<ReturnType<typeof loadEvidence>>).rows.length).toBe(61);
			const order = statements.map((s) =>
				/chunk_lo|min_id|ORDER BY e\.id ASC/.test(s.text) ? "loader" : "reader",
			);
			const loaderAt = order.flatMap((kind, i) => (kind === "loader" ? [i] : []));
			expect(loaderAt.length).toBeGreaterThanOrEqual(2);
			expect(order.filter((kind) => kind === "reader")).toHaveLength(25);
			for (let i = 1; i < loaderAt.length; i++) {
				expect((loaderAt[i] as number) - (loaderAt[i - 1] as number) - 1).toBeLessThanOrEqual(5);
			}
		}, 60_000);
	});

	describePostgresOnly("on Postgres", () => {
		test("a read finishes while a job holds the queue", async () => {
			const { sessionId } = await seeded([F.promptRow(), F.editRow()]);
			let release = () => {};
			const held = runInOwnTurn(
				() =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			);
			try {
				expect((await read(sessionId)).edits).toHaveLength(1);
				const detail = await readFileChangeDetail(sessionId, [1]);
				expect(detail?.notFound).toEqual([1]);
			} finally {
				release();
				await held;
			}
		}, 10_000);
	});
});

describe("budgets", () => {
	const LIMIT = FILE_CHANGE_LIMITS.editBytes;
	const fills = {
		"highly compressible": (n: number) => "x".repeat(n),
		incompressible: (n: number) => randomBytes(n).toString("base64").slice(0, n),
		multibyte: (n: number) => "é".repeat(Math.floor(n / 2)) + "a".repeat(n % 2),
	};

	for (const [name, fill] of Object.entries(fills)) {
		test(`${LIMIT} bytes loads and one more is too_large, ${name}`, async () => {
			const at = F.inputOfBytes(LIMIT, fill);
			const over = F.inputOfBytes(LIMIT + 1, fill);
			expect(Buffer.byteLength(JSON.stringify(at))).toBe(LIMIT);
			expect(Buffer.byteLength(JSON.stringify(over))).toBe(LIMIT + 1);
			if (name === "multibyte") expect(JSON.stringify(at).length).toBeLessThan(LIMIT);
			const { sessionId, ids } = await seeded([F.toolRow("Write", at), F.toolRow("Write", over)]);
			const page = await read(sessionId);
			expect(page.edits.map((e) => e.content)).toEqual(["recorded", "too_large"]);
			expect(page.edits[1]?.files).toEqual([]);
			const detail = await readFileChangeDetail(sessionId, ids);
			expect(detail?.edits.map((e) => e.eventId)).toEqual([ids[0]]);
			expect(detail?.notFound).toEqual([ids[1]]);
			if (name === "incompressible" && process.env.AGENTPULSE_TEST_BACKEND === "postgres") {
				const stored = await executeRows<{ n: number }>(
					getDb(),
					sql`SELECT pg_column_size(tool_input) AS n FROM events WHERE id = ${ids[0]}`,
				);
				expect(Number(stored[0]?.n)).toBeGreaterThan(LIMIT * 0.7);
			}
		});
	}

	test("page diff steps running out gives null counts and keeps the edits", async () => {
		const row = () =>
			F.toolRow("Edit", { file_path: "a.ts", old_string: "a\nb\nc\n", new_string: "a\nx\nc\ny\n" });
		const { sessionId } = await seeded([row(), row()]);
		const page = await read(sessionId, undefined, { pageSteps: 20 });
		expect(page.edits).toHaveLength(2);
		// Newest first gets the steps.
		expect(page.edits[1]?.files[0]).toMatchObject({ added: 2, removed: 1, exact: true });
		expect(page.edits[0]?.files[0]).toMatchObject({ added: null, removed: null, exact: false });
		const perEdit = await read(sessionId, undefined, { editSteps: 0 });
		expect(perEdit.edits.map((e) => e.files[0]?.added)).toEqual([null, null]);
	});

	test("counts: a write is lines written, a patch counts its own lines", async () => {
		const { sessionId } = await seeded([
			F.toolRow("Write", { file_path: "new.ts", content: "a\nb\n" }),
			F.toolRow("apply_patch", "*** Begin Patch\n*** Add File: p.ts\n+a\n+b\n*** End Patch", {
				toolResponse: "Success. Updated the following files:\nA p.ts",
			}),
		]);
		const page = await read(sessionId);
		expect(page.edits[0]?.files).toEqual([
			{ path: "new.ts", op: "write", added: 0, removed: 0, writtenLines: 2, exact: true },
		]);
		expect(page.edits[1]?.files).toEqual([
			{ path: "p.ts", op: "create", added: 2, removed: 0, exact: true },
		]);
	});

	test("parsing and diffing yield once 4 ms have passed, checked after each edit", async () => {
		const { sessionId, ids } = await seeded(Array.from({ length: 10 }, () => F.editRow()));
		for (const run of [
			(options: object) => readFileChangeIndex(sessionId, undefined, options),
			(options: object) => readFileChangeDetail(sessionId, ids, options),
		]) {
			let time = 0;
			let yields = 0;
			await run({
				now: () => {
					time += 1.5;
					return time;
				},
				pause: async () => {
					yields++;
				},
			});
			expect(yields).toBe(3);
		}
	});

	test("an excerpt is cut at 300 characters and says so", async () => {
		const { sessionId } = await seeded([
			F.promptRow("p".repeat(300)),
			F.promptRow("p".repeat(301)),
			F.promptRow(null),
		]);
		const page = await read(sessionId);
		expect(page.prompts.map((p) => [p.excerpt?.length ?? null, p.excerptCut])).toEqual([
			[300, false],
			[300, true],
			[null, false],
		]);
	});
});

describe("results", () => {
	const PATCH = "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch";
	const OK = "Success. Updated the following files:\nM a.ts";
	const RESPONSES: [string, string | null, "applied" | "failed" | "unconfirmed"][] = [
		["plain text", OK, "applied"],
		["a wrapped plain text", `Exit code: 0\nOutput:\n${OK}`, "applied"],
		["the freeform preamble", `Exit code: 0\nWall time: 0.1 seconds\nOutput:\n${OK}`, "applied"],
		[
			"the exec preamble",
			`Chunk ID: a1f3\nWall time: 0.0312 seconds\nProcess exited with code 0\nOriginal token count: 12\nOutput:\n${OK}`,
			"applied",
		],
		["a cut-output preamble", `Exit code: 0\nTotal output lines: 900\nOutput:\n\n${OK}`, "applied"],
		["a failing preamble", `Exit code: 1\nWall time: 0 seconds\nOutput:\n${OK}`, "failed"],
		["the line after other output", `patch rejected\n${OK}`, "unconfirmed"],
		[
			"the line quoted after the preamble",
			`Exit code: 0\nOutput:\nerror: expected\n${OK}`,
			"unconfirmed",
		],
		["{output}", JSON.stringify({ output: OK, metadata: { exit_code: 0 } }), "applied"],
		["{stdout}", JSON.stringify({ stdout: OK }), "applied"],
		[
			"cut JSON",
			JSON.stringify({ output: `${OK}\n${"M b.ts\n".repeat(400)}` }).slice(0, 2000),
			"applied",
		],
		["a non-zero exit code", JSON.stringify({ output: OK, exit_code: 1 }), "failed"],
		["an unknown object", JSON.stringify({ result: OK }), "unconfirmed"],
		["the words mid-line", `not ${OK}`, "unconfirmed"],
		["null", null, "unconfirmed"],
	];
	// The agent type is the sender's claim, so the patch tool decides too; OpenCode has its own failure event.
	const AGENTS = ["codex_cli", "claude_code", "copilot_cli", "opencode"];

	for (const agentType of AGENTS) {
		test(`apply_patch in a ${agentType} session`, async () => {
			const rows = RESPONSES.map(([, response]) =>
				F.toolRow("apply_patch", PATCH, { toolResponse: response }),
			);
			const { sessionId, ids } = await seeded(rows, agentType);
			const page = await read(sessionId);
			const want = RESPONSES.map(([name, , result]) => [
				name,
				agentType === "opencode" ? "applied" : result,
			]);
			expect(page.edits.map((e, i) => [RESPONSES[i]?.[0], e.result])).toEqual(want);
			for (const edit of page.edits) {
				expect(edit.content).toBe(edit.result === "applied" ? "recorded" : null);
				expect(edit.files.length > 0).toBe(edit.result === "applied");
			}
			const detail = await readFileChangeDetail(sessionId, ids);
			const applied = page.edits.filter((e) => e.result === "applied").map((e) => e.eventId);
			expect(detail?.edits.map((e) => e.eventId)).toEqual(applied);
			expect(detail?.notFound).toEqual(ids.filter((id) => !applied.includes(id)));
		});
	}

	test("a Codex session needs the success line for any edit tool; Claude does not", async () => {
		const codex = await seeded([F.editRow()], "codex_cli");
		expect((await read(codex.sessionId)).edits[0]?.result).toBe("unconfirmed");
		const claude = await seeded([F.editRow()]);
		expect((await read(claude.sessionId)).edits[0]?.result).toBe("applied");
	});

	test("Pre and Post list once, a failure is failed, and a denied call is not listed", async () => {
		const { sessionId, ids } = await seeded([
			F.editRow({ eventType: "PreToolUse" }),
			F.editRow(),
			F.editRow({ eventType: "PreToolUse" }),
			F.editRow({ eventType: "PostToolUseFailure" }),
			F.editRow({ eventType: "PreToolUse" }),
		]);
		const page = await read(sessionId);
		expect(page.edits.map((e) => [e.eventId, e.result, e.content])).toEqual([
			[ids[1], "applied", "recorded"],
			[ids[3], "failed", null],
		]);
	});

	test("detail: what it can't give is notFound, what doesn't fit is notReturned", async () => {
		const other = await seeded([F.editRow()]);
		const { sessionId, ids } = await seeded([
			sizedEdit(),
			sizedEdit(),
			sizedEdit(),
			F.promptRow(),
			F.editRow({ eventType: "PostToolUseFailure" }),
			F.toolRow("Write", null),
			F.editRow(),
		]);
		await getDb()
			.delete(events)
			.where(eq(events.id, ids[6] as number));
		const asked = [...ids, other.ids[0] as number];
		const detail = await readFileChangeDetail(sessionId, asked, {
			limits: { editBytes: 400, detailBytes: 500 },
		});
		expect(detail?.edits.map((e) => e.eventId)).toEqual(ids.slice(0, 2));
		expect(detail?.notReturned).toEqual([ids[2]]);
		expect(detail?.notFound).toEqual(
			[other.ids[0], ids[3], ids[4], ids[5], ids[6]].sort((a, b) => Number(a) - Number(b)),
		);
	});

	test("detail: an answer holds a bounded number of patch lines, and says what it cut", async () => {
		const patch = (lines: number) =>
			F.toolRow(
				"apply_patch",
				`*** Begin Patch\n*** Add File: p.ts\n${"+x\n".repeat(lines)}*** End Patch`,
			);
		const count = (edit: { files: { blocks: unknown[] }[] } | undefined) =>
			(edit?.files[0]?.blocks as { lines: unknown[] }[]).reduce((n, b) => n + b.lines.length, 0);
		const { sessionId, ids } = await seeded([patch(30), patch(5), patch(5)], "opencode");
		const options = { limits: { detailLines: 20 } };

		const first = await readFileChangeDetail(sessionId, ids, options);
		expect(first?.edits.map((e) => [e.eventId, e.cut, count(e)])).toEqual([[ids[0], true, 20]]);
		expect(first?.notReturned).toEqual(ids.slice(1));

		// Asked for again they arrive whole, and an edit that doesn't fit waits rather than being cut.
		const rest = await readFileChangeDetail(sessionId, ids.slice(1), options);
		expect(rest?.edits.map((e) => [e.cut, count(e)])).toEqual([
			[false, 5],
			[false, 5],
		]);
		const some = await readFileChangeDetail(sessionId, ids.slice(1), {
			limits: { detailLines: 7 },
		});
		expect(some?.edits.map((e) => e.eventId)).toEqual([ids[1] as number]);
		expect(some?.notReturned).toEqual([ids[2] as number]);
	});

	test("an unknown session is null, and fork and managed Codex rows give nothing", async () => {
		expect(await readFileChangeIndex("fc-no-such-session")).toBeNull();
		expect(await readFileChangeDetail("fc-no-such-session", [1])).toBeNull();
		const fork = await seeded([
			{ eventType: "HeadlessStatus", category: "progress_update", content: "Write: ran" },
			{ eventType: "HeadlessPromptSubmitted", category: "prompt", content: "go" },
		]);
		const managed = await seeded(
			[
				{ eventType: "PermissionRequest", content: "Codex asks to change 2 files" },
				{ eventType: "ManagedApprovalResolved", content: "accepted" },
			],
			"codex_cli",
		);
		for (const { sessionId } of [fork, managed]) {
			const page = await read(sessionId);
			expect([page.prompts, page.edits, page.nextBeforeId]).toEqual([[], [], null]);
		}
	});

	describeSqliteOnly(
		"a row whose input is not JSON (a Postgres json column can't hold one)",
		() => {
			test("is unreadable, and the log names its id and none of its text", async () => {
				const { sessionId, ids } = await seeded([F.editRow()]);
				await executeRows(
					getDb(),
					sql`UPDATE events SET tool_input = 'SECRETPATH/{not json' WHERE id = ${ids[0]} RETURNING id`,
				);
				const logs: string[] = [];
				const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
					logs.push(args.map(String).join(" "));
				});
				try {
					const page = await read(sessionId);
					expect(page.edits[0]?.content).toBe("unreadable");
					const detail = await readFileChangeDetail(sessionId, ids);
					expect(detail?.notFound).toEqual(ids);
				} finally {
					spy.mockRestore();
				}
				expect(logs).toHaveLength(2);
				for (const line of logs) {
					expect(line).toContain(String(ids[0]));
					expect(line).not.toMatch(/SECRETPATH|not json|Unexpected/);
				}
			});
		},
	);
});
