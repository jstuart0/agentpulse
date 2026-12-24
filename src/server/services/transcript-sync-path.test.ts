/**
 * The transcript sync worker (AGEN-163): path judging, the exclude rules, the cursor and its resets, the read
 * bounds, the hot queue and the sweep, the switch, the logs and the status. The database is the test database
 * (imported first, so config can never freeze at ./data).
 */
import "../db/__test_db.js";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { eq } from "drizzle-orm";
import { getDb, initializeDatabase } from "../db/client.js";
import { events, sessions, transcriptCursors } from "../db/schema/index.js";
import {
	CODEX_THREAD_ID,
	type FixtureHome,
	claudeAssistantLine,
	codexAgentLine,
	makeFixtureHome,
	writeLines,
} from "../test-utils/transcript-fixtures.js";
import * as processor from "./event-processor.js";
import type { TranscriptFs } from "./transcript-path.js";
import {
	type TranscriptSyncOptions,
	TranscriptSyncWorker,
	readTranscriptSlice,
} from "./transcript-sync.js";

await initializeDatabase();

const cleanup: string[] = [];
afterAll(() => {
	for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

let fx: FixtureHome;
let now = 1_800_000_000_000;
const clock = () => now;

beforeEach(async () => {
	await getDb().delete(sessions);
	fx = makeFixtureHome();
	cleanup.push(fx.home);
	now = 1_800_000_000_000;
});

const BLANK_ENV = { CODEX_HOME: "", CLAUDE_CONFIG_DIR: "", XDG_CONFIG_HOME: "" };

function worker(over: Partial<TranscriptSyncOptions> = {}): TranscriptSyncWorker {
	return new TranscriptSyncWorker({
		env: { ...BLANK_ENV },
		home: fx.home,
		setting: () => "on",
		clock,
		random: () => 0,
		containerProbe: () => false,
		...over,
	});
}

type Seed = {
	id: string;
	path?: string | null;
	agent?: "claude_code" | "codex_cli" | "copilot_cli";
	cwd?: string | null;
	activity?: string;
	metadata?: Record<string, unknown>;
};

async function seed(s: Seed): Promise<void> {
	await getDb()
		.insert(sessions)
		.values({
			sessionId: s.id,
			displayName: s.id,
			agentType: s.agent ?? "claude_code",
			status: "active",
			transcriptPath: s.path === undefined ? fx.claudeFile(s.id) : s.path,
			cwd: s.cwd === undefined ? join(fx.home, "work") : s.cwd,
			lastActivityAt: s.activity ?? new Date(now).toISOString(),
			metadata: s.metadata ?? {},
		});
}

async function texts(id: string): Promise<string[]> {
	const rows = await getDb()
		.select()
		.from(events)
		.where(eq(events.sessionId, id))
		.orderBy(events.id);
	return rows
		.filter((r) => r.eventType === "TranscriptAssistantMessage")
		.map((r) => r.content ?? "");
}

async function cursor(id: string) {
	const [row] = await getDb()
		.select()
		.from(transcriptCursors)
		.where(eq(transcriptCursors.sessionId, id));
	return row;
}

function writeRules(...lines: string[]) {
	const dir = join(fx.home, ".agentpulse");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const file = join(dir, "exclude");
	writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
	chmodSync(file, 0o600);
}

/** A worker that has already looked at the rules once, so rows seeded after it are not reset by that first look (L2). */
async function warmedWorker(): Promise<TranscriptSyncWorker> {
	const w = worker();
	await w.tick();
	(w as unknown as { rebuildNow: boolean }).rebuildNow = true;
	return w;
}

function removeRules() {
	rmSync(join(fx.home, ".agentpulse"), { recursive: true, force: true });
}

/** A counting wrapper over the real filesystem calls (the seam's contract). */
function recordingFs(): { fs: TranscriptFs; realpaths: string[]; calls: () => number } {
	const realpaths: string[] = [];
	let n = 0;
	const fs: TranscriptFs = {
		realpath: async (p) => {
			n++;
			realpaths.push(p);
			return realpathSync.native(p);
		},
		lstat: async (p) => {
			n++;
			const { lstat } = await import("node:fs/promises");
			return (await lstat(p, { bigint: true })) as never;
		},
		open: async (p, flags) => {
			n++;
			const { open } = await import("node:fs/promises");
			return open(p, flags);
		},
		fstat: async (h) => {
			n++;
			return (await h.stat({ bigint: true })) as never;
		},
	};
	return { fs, realpaths, calls: () => n };
}

describe("what is read", () => {
	test("(e) a valid Claude file gives its sentinel", async () => {
		await seed({ id: "e-1" });
		writeLines(fx.claudeFile("e-1"), claudeAssistantLine("sentinel-e"));
		await worker().tick();
		expect(await texts("e-1")).toEqual(["sentinel-e"]);
	});

	test("(a) a transcript-shaped file outside the root gives 0 events, and the log has no path", async () => {
		const stray = join(fx.home, "stray");
		mkdirSync(stray, { recursive: true });
		const file = join(stray, "a-1.jsonl");
		writeLines(file, claudeAssistantLine("never-stored"));
		await seed({ id: "a-1", path: file });
		const logged: string[] = [];
		const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			logged.push(args.map(String).join(" "));
		});
		try {
			await worker().tick();
		} finally {
			spy.mockRestore();
		}
		expect(await texts("a-1")).toEqual([]);
		const row = await cursor("a-1");
		expect(row?.state).toBe("rejected");
		expect(row?.rejectReason).toBe("outside_root");
		const text = logged.join("\n");
		expect(text).toContain("transcript_path_rejected");
		expect(text).not.toContain(stray);
		expect(text).not.toContain(file);
	});

	test("(b) a partial line written in two halves gives exactly one event", async () => {
		await seed({ id: "b-1" });
		const file = fx.claudeFile("b-1");
		const line = claudeAssistantLine("sentinel-b");
		writeFileSync(file, line.slice(0, 40));
		const w = worker();
		await w.tick();
		expect(await texts("b-1")).toEqual([]);
		expect((await cursor("b-1"))?.byteOffset).toBe(0);
		writeFileSync(file, line);
		await w.tick();
		expect(await texts("b-1")).toEqual(["sentinel-b"]);
		await w.tick();
		expect(await texts("b-1")).toEqual(["sentinel-b"]);
	});

	test("(c) a permissionWait written mid-tick survives", async () => {
		await seed({ id: "c-1", metadata: { keep: true } });
		writeLines(fx.claudeFile("c-1"), claudeAssistantLine("sentinel-c"));
		const original = processor.insertNormalizedEvents;
		const wait = { ids: ["approval:x"], anon: 0, prevStatus: null };
		const spy = spyOn(processor, "insertNormalizedEvents").mockImplementation(async (...args) => {
			await getDb()
				.update(sessions)
				.set({ metadata: { keep: true, permissionWait: wait } })
				.where(eq(sessions.sessionId, "c-1"));
			return original(...args);
		});
		try {
			await worker().tick();
		} finally {
			spy.mockRestore();
		}
		const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, "c-1"));
		expect((row?.metadata as Record<string, unknown>).permissionWait).toEqual(wait);
		expect((row?.metadata as Record<string, unknown>).transcriptCursor).toBeUndefined();
	});

	test("(d) Copilot makes no fs call", async () => {
		await seed({ id: "d-1", agent: "copilot_cli", path: join(fx.claudeRoot, "x", "d-1.jsonl") });
		const { fs, calls } = recordingFs();
		const w = worker({
			fs,
			roots: {
				claude_code: [{ configured: fx.claudeRoot, real: fx.claudeRoot }],
				codex_cli: [{ configured: fx.codexRoot, real: fx.codexRoot }],
			},
		});
		await w.tick();
		expect(calls()).toBe(0);
		expect((await cursor("d-1"))?.rejectReason).toBe("no_parser");
	});

	test("Codex: the rollout file bound to the thread id syncs", async () => {
		await seed({
			id: CODEX_THREAD_ID,
			agent: "codex_cli",
			path: fx.codexFile(CODEX_THREAD_ID),
		});
		writeLines(fx.codexFile(CODEX_THREAD_ID), codexAgentLine("sentinel-codex"));
		await worker().tick();
		expect(await texts(CODEX_THREAD_ID)).toEqual(["sentinel-codex"]);
	});
});

describe("the read bounds", () => {
	const bigLine = (tag: string, bytes: number) =>
		`${JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "text", text: `${tag}-${"x".repeat(bytes)}` }] },
		})}\n`;

	test("(f1, f2) 3 MiB of 600 lines takes at least two passes and each pass reads at most 1 MiB", async () => {
		await seed({ id: "f-1" });
		const filler = "y".repeat(5000);
		const lines: string[] = [];
		for (let i = 0; i < 600; i++) lines.push(claudeAssistantLine(`f-${i}-${filler}`));
		writeLines(fx.claudeFile("f-1"), ...lines);
		const w = worker();
		let passes = 0;
		let last = 0;
		for (; passes < 20; passes++) {
			await w.tick();
			const read = w.getStatus({ manage: false }).counts.bytesRead;
			expect(read - last).toBeLessThanOrEqual(1024 * 1024);
			if (read === last) break;
			last = read;
		}
		expect(passes).toBeGreaterThanOrEqual(2);
		expect((await texts("f-1")).length).toBeGreaterThan(500);
	});

	test("(g) a 2 MiB line is read whole", async () => {
		await seed({ id: "g-1" });
		writeFileSync(fx.claudeFile("g-1"), bigLine("g", 2 * 1024 * 1024));
		const w = worker();
		await w.tick();
		// Read whole, then clamped by the event content cap: the redaction marker sits in the middle.
		const [text] = await texts("g-1");
		expect(text).toContain("[REDACTED:over_limit]");
		expect(w.getStatus({ manage: false }).counts.linesTooLong).toBe(0);
	});

	test("(g2) a newline-free long line costs one pass at most 4 MiB of reading, not 1 MiB then 4 MiB again", async () => {
		const MIB = 1024 * 1024;
		const data = Buffer.alloc(6 * MIB, 0x61);
		let total = 0;
		const handle = {
			async read(buffer: Buffer, offset: number, length: number, position: number) {
				const n = Math.max(0, Math.min(length, data.length - position));
				data.copy(buffer, offset, position, position + n);
				total += n;
				return { bytesRead: n };
			},
		};
		// The worker reads the 4 KiB head first and hands the rest of the 4 MiB to the slice read.
		const HEAD = 4096;
		const slice = await readTranscriptSlice(handle, 0, data.length, false, 4 * MIB - HEAD);
		expect(total + HEAD).toBeLessThanOrEqual(4 * MIB);
		expect(slice.bytesRead).toBe(total);
		expect(slice.lineTooLong).toBe(true);
		// A 2 MiB line with its newline is still read whole inside the same budget.
		const whole = Buffer.concat([Buffer.alloc(2 * MIB, 0x62), Buffer.from("\n")]);
		total = 0;
		const read2 = {
			async read(buffer: Buffer, offset: number, length: number, position: number) {
				const n = Math.max(0, Math.min(length, whole.length - position));
				whole.copy(buffer, offset, position, position + n);
				total += n;
				return { bytesRead: n };
			},
		};
		const ok = await readTranscriptSlice(read2, 0, whole.length, false);
		expect(ok.lines).toHaveLength(1);
		expect(ok.lines[0]).toHaveLength(2 * MIB);
		expect(total).toBeLessThanOrEqual(4 * MIB);
	});

	test("(h) a 5 MiB line is skipped and the next valid line is inserted, with the cursor moving each tick", async () => {
		await seed({ id: "h-1" });
		const huge = bigLine("h", 5 * 1024 * 1024);
		writeLines(fx.claudeFile("h-1"), huge, claudeAssistantLine("sentinel-h"));
		const w = worker();
		const offsets: number[] = [];
		for (let i = 0; i < 3; i++) {
			await w.tick();
			offsets.push((await cursor("h-1"))?.byteOffset ?? -1);
		}
		expect(w.getStatus({ manage: false }).counts.linesTooLong).toBe(1);
		expect(offsets[0]).toBeGreaterThan(0);
		expect(offsets[1]).toBeGreaterThan(offsets[0]);
		expect(offsets[2]).toBeGreaterThan(offsets[1]);
		expect(await texts("h-1")).toEqual(["sentinel-h"]);
	});
});

describe("the exclude rules of this machine", () => {
	const excluded = () => join(fx.home, "secret-project");

	test("(i) a rule match marks the session excluded; removing the rule (L2) re-enables sync", async () => {
		mkdirSync(excluded(), { recursive: true });
		writeRules(excluded());
		await seed({ id: "i-1", cwd: join(excluded(), "sub") });
		writeLines(fx.claudeFile("i-1"), claudeAssistantLine("sentinel-i"));
		const w = worker();
		await w.tick();
		expect(await texts("i-1")).toEqual([]);
		expect((await cursor("i-1"))?.state).toBe("excluded");

		// An unrelated edit of the rules re-judges the row, and the rule still matches: still excluded.
		writeRules(excluded(), join(fx.home, "unrelated"));
		await w.tick();
		await w.tick();
		expect(await texts("i-1")).toEqual([]);
		expect((await cursor("i-1"))?.state).toBe("excluded");

		// The rule goes: the row is judged again and the session syncs.
		removeRules();
		await w.tick();
		await w.tick();
		expect(await texts("i-1")).toEqual(["sentinel-i"]);
		expect((await cursor("i-1"))?.state).toBe("ok");
	});

	test("(i3) L2: a rejected row expires after 24 hours, and not before", async () => {
		await seed({ id: "i3-1", path: "relative/i3-1.jsonl" });
		const w = worker();
		await w.tick();
		expect((await cursor("i3-1"))?.state).toBe("rejected");
		// The path is fixed; the roots did not change. Before the expiry the verdict stands.
		await getDb()
			.update(sessions)
			.set({ transcriptPath: fx.claudeFile("i3-1") })
			.where(eq(sessions.sessionId, "i3-1"));
		writeLines(fx.claudeFile("i3-1"), claudeAssistantLine("sentinel-i3"));
		const held = now;
		for (let i = 0; i < 12; i++) await w.tick();
		expect((await cursor("i3-1"))?.state).toBe("rejected");
		now = held + 24 * 60 * 60 * 1000 + 1000;
		try {
			for (let i = 0; i < 12; i++) await w.tick();
			expect(await texts("i3-1")).toEqual(["sentinel-i3"]);
		} finally {
			now = held;
		}
	});

	test("(i2) no_cwd with rules present is undecided, not sticky: it syncs once a hook gives a cwd", async () => {
		writeRules(join(fx.home, "unrelated"));
		await seed({ id: "i2-1", cwd: null });
		writeLines(fx.claudeFile("i2-1"), claudeAssistantLine("sentinel-i2"));
		const w = worker();
		await w.tick();
		expect(await texts("i2-1")).toEqual([]);
		expect(w.getStatus({ manage: false }).counts.excludeUndecided).toBe(1);
		expect(await cursor("i2-1")).toBeUndefined();
		await getDb()
			.update(sessions)
			.set({ cwd: join(fx.home, "work"), lastActivityAt: new Date(now + 1000).toISOString() })
			.where(eq(sessions.sessionId, "i2-1"));
		await w.tick();
		expect(await texts("i2-1")).toEqual(["sentinel-i2"]);
	});

	test("(i3) an allowed session under an unrelated valid rule syncs", async () => {
		writeRules(join(fx.home, "unrelated"));
		await seed({ id: "i3-1" });
		writeLines(fx.claudeFile("i3-1"), claudeAssistantLine("sentinel-i3"));
		await worker().tick();
		expect(await texts("i3-1")).toEqual(["sentinel-i3"]);
	});

	test("(j) invalid rules read and advance nothing, then the same lines are inserted once they are fixed", async () => {
		writeRules("relative/not-absolute");
		await seed({ id: "j-1" });
		writeLines(fx.claudeFile("j-1"), claudeAssistantLine("sentinel-j"));
		const w = worker();
		await w.tick();
		expect(await texts("j-1")).toEqual([]);
		expect(await cursor("j-1")).toBeUndefined();
		const status = w.getStatus({ manage: true });
		expect(status).toMatchObject({ active: false, reason: "rules_invalid", rules: "invalid" });
		removeRules();
		await w.tick();
		expect(await texts("j-1")).toEqual(["sentinel-j"]);
	});

	test("(k) a rule added after the first pass stops the next", async () => {
		mkdirSync(excluded(), { recursive: true });
		await seed({ id: "k-1", cwd: join(excluded(), "sub") });
		const file = fx.claudeFile("k-1");
		writeLines(file, claudeAssistantLine("first-k"));
		const w = worker();
		await w.tick();
		expect(await texts("k-1")).toEqual(["first-k"]);
		writeRules(excluded());
		writeFileSync(file, claudeAssistantLine("first-k") + claudeAssistantLine("second-k"));
		await w.tick();
		expect(await texts("k-1")).toEqual(["first-k"]);
		expect((await cursor("k-1"))?.state).toBe("excluded");
	});

	test("(l) an excluded cwd inside the lines, under an allowed session cwd: nothing is stored and the session is excluded", async () => {
		mkdirSync(excluded(), { recursive: true });
		writeRules(excluded());
		await seed({ id: "l-1" });
		writeLines(
			fx.claudeFile("l-1"),
			claudeAssistantLine("never-l", { cwd: join(excluded(), "deep") }),
		);
		await worker().tick();
		expect(await texts("l-1")).toEqual([]);
		expect((await cursor("l-1"))?.state).toBe("excluded");
	});

	test("(l2) a cwd spelled \\u0063wd is judged like a literal one: nothing is stored and the session is excluded", async () => {
		mkdirSync(excluded(), { recursive: true });
		writeRules(excluded());
		await seed({ id: "l2-1" });
		const line = claudeAssistantLine("never-l2", { cwd: join(excluded(), "deep") }).replace(
			'"cwd"',
			'"c\\u0077d"',
		);
		expect(line).toContain("\\u0077");
		writeLines(fx.claudeFile("l2-1"), line);
		await worker().tick();
		expect(await texts("l2-1")).toEqual([]);
		expect((await cursor("l2-1"))?.state).toBe("excluded");
	});
});

describe("roots, rejections and the backoff", () => {
	test("(m) a root created after start syncs within one refresh", async () => {
		const bare = realpathSync(mkdtempSync(join(tmpdir(), "ap-bare-home-")));
		cleanup.push(bare);
		const root = join(bare, ".claude", "projects", "p");
		const file = join(root, "m-1.jsonl");
		await seed({ id: "m-1", path: file });
		const w = worker({ home: bare });
		await w.tick();
		mkdirSync(root, { recursive: true });
		writeLines(file, claudeAssistantLine("sentinel-m"));
		now += 61_000;
		await w.tick();
		expect(await texts("m-1")).toEqual(["sentinel-m"]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"(n) an unreadable file is operational and readable again after the backoff",
		async () => {
			await seed({ id: "n-1" });
			const file = fx.claudeFile("n-1");
			writeLines(file, claudeAssistantLine("sentinel-n"));
			chmodSync(file, 0o000);
			const w = worker();
			try {
				await w.tick();
				expect(w.getStatus({ manage: false }).counts.operational.unreadable).toBe(1);
				expect(await texts("n-1")).toEqual([]);
			} finally {
				chmodSync(file, 0o644);
			}
			now += 5_000;
			await w.tick();
			expect(await texts("n-1")).toEqual(["sentinel-n"]);
		},
	);

	test("(n2) a policy rejection is persisted and not retried; changing the roots clears it", async () => {
		const elsewhere = join(fx.home, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		const target = join(elsewhere, "n2-1.jsonl");
		writeLines(target, claudeAssistantLine("sentinel-n2"));
		const link = fx.claudeFile("n2-1");
		symlinkSync(target, link);
		await seed({ id: "n2-1" });
		const { fs, calls } = recordingFs();
		const env: Record<string, string> = { ...BLANK_ENV };
		const w = worker({ fs, env });
		await w.tick();
		expect((await cursor("n2-1"))?.rejectReason).toBe("outside_root");
		const afterFirst = calls();
		now += 2_000;
		await w.tick();
		await w.tick();
		expect(calls()).toBe(afterFirst);

		// The roots change: the same layout, now allowed through a second Claude root.
		env.CLAUDE_CONFIG_DIR = join(fx.home, "elsewhere-cfg");
		mkdirSync(join(env.CLAUDE_CONFIG_DIR, "projects"), { recursive: true });
		now += 61_000;
		await w.tick();
		expect(calls()).toBeGreaterThan(afterFirst);
		expect((await cursor("n2-1"))?.rejectReason).toBe("outside_root");
	});

	test("(o) the missing backoff runs 5, 10, 20 ... 300 seconds", async () => {
		await seed({ id: "o-1" });
		const w = worker();
		const missing = () => w.getStatus({ manage: false }).counts.operational.missing;
		await w.tick();
		expect(missing()).toBe(1);
		let delay = 5_000;
		let expected = 1;
		for (let i = 0; i < 8; i++) {
			now += delay - 1;
			await w.tick();
			expect(missing()).toBe(expected);
			now += 1;
			await w.tick();
			expected++;
			expect(missing()).toBe(expected);
			delay = Math.min(delay * 2, 300_000);
		}
		expect(delay).toBe(300_000);
	});

	test("(o2) a last_activity_at bump resets the backoff, and the next tick opens the file", async () => {
		await seed({ id: "o2-1" });
		const w = worker();
		await w.tick();
		await w.tick();
		expect(w.getStatus({ manage: false }).counts.operational.missing).toBe(1);
		writeLines(fx.claudeFile("o2-1"), claudeAssistantLine("sentinel-o2"));
		await getDb()
			.update(sessions)
			.set({ lastActivityAt: new Date(now + 500).toISOString() })
			.where(eq(sessions.sessionId, "o2-1"));
		await w.tick();
		expect(await texts("o2-1")).toEqual(["sentinel-o2"]);
	});
});

describe("backoff release beyond one scan slice", () => {
	test("(o3) with 205 backed-off sessions, one whose activity moved is released on the next tick", async () => {
		await seedMany("o3", 205, () => null);
		await seed({ id: "o3-target", path: undefined });
		const w = worker();
		await w.tick();
		const entries = w as unknown as {
			backoff: Map<string, { until: number; delay: number; lastActivityAt: string | null }>;
			backoffScan: number;
		};
		const rows = await getDb().select().from(sessions);
		entries.backoff.clear();
		// The target goes in last, so it sits past the first 200 entries a scan slice covers.
		const ordered = rows.filter(
			(r) => r.sessionId.startsWith("o3-") && r.sessionId !== "o3-target",
		);
		for (const r of ordered) {
			entries.backoff.set(r.sessionId, {
				until: now + 3_600_000,
				delay: 5_000,
				lastActivityAt: r.lastActivityAt,
			});
		}
		const t = rows.find((r) => r.sessionId === "o3-target");
		entries.backoff.set("o3-target", {
			until: now + 3_600_000,
			delay: 5_000,
			lastActivityAt: t?.lastActivityAt ?? null,
		});
		entries.backoffScan = 0;
		expect(entries.backoff.size).toBeGreaterThan(200);
		writeLines(fx.claudeFile("o3-target"), claudeAssistantLine("sentinel-o3"));
		await getDb()
			.update(sessions)
			.set({ lastActivityAt: new Date(now + 500).toISOString() })
			.where(eq(sessions.sessionId, "o3-target"));
		await w.tick();
		expect(await texts("o3-target")).toEqual(["sentinel-o3"]);
	});
});

describe("backoff release for a swept session", () => {
	test("(o4) a swept session in backoff behind 201+ entries is served on the tick after its activity moves", async () => {
		await seedMany("o4", 205, () => null);
		await seed({ id: "o4-sweep" });
		const w = worker();
		const internals = w as unknown as {
			backoff: Map<string, { until: number; delay: number; lastActivityAt: string | null }>;
			backoffScan: number;
			sweep: Array<{ sessionId: string }>;
			hot: Array<{ sessionId: string }>;
		};
		await w.tick();
		// Serve the target through the sweep only: it is not in the hot queue, and its file is missing, so it backs off.
		internals.backoff.clear();
		internals.hot = [];
		internals.sweep = (await getDb()
			.select()
			.from(sessions)
			.where(eq(sessions.sessionId, "o4-sweep"))) as never;
		await w.tick();
		expect(internals.backoff.has("o4-sweep")).toBe(true);
		expect(internals.sweep.some((r) => r.sessionId === "o4-sweep")).toBe(false);
		// Pad past one scan slice, with the target first in line so a rotation from 0 would still reach it last.
		const rows = await getDb().select().from(sessions);
		for (const r of rows) {
			if (r.sessionId.startsWith("o4-") && r.sessionId !== "o4-sweep") {
				internals.backoff.set(r.sessionId, {
					until: now + 3_600_000,
					delay: 5_000,
					lastActivityAt: r.lastActivityAt,
				});
			}
		}
		const target = internals.backoff.get("o4-sweep");
		internals.backoff.delete("o4-sweep");
		if (target) internals.backoff.set("o4-sweep", target);
		internals.backoffScan = 0;
		expect(internals.backoff.size).toBeGreaterThan(200);
		internals.hot = [];
		writeLines(fx.claudeFile("o4-sweep"), claudeAssistantLine("sentinel-o4"));
		await getDb()
			.update(sessions)
			.set({ lastActivityAt: new Date(now + 500).toISOString() })
			.where(eq(sessions.sessionId, "o4-sweep"));
		await w.tick();
		expect(await texts("o4-sweep")).toEqual(["sentinel-o4"]);
	});
});

describe("the cursor and its resets", () => {
	test("(p1) a replacement with a different head (new inode) resets to 0", async () => {
		await seed({ id: "p1-1" });
		const file = fx.claudeFile("p1-1");
		writeLines(file, claudeAssistantLine("old-head-p1"));
		const w = worker();
		await w.tick();
		unlinkSync(file);
		writeLines(file, claudeAssistantLine("new-head-p1"), claudeAssistantLine("more-p1"));
		await w.tick();
		expect(await texts("p1-1")).toEqual(["old-head-p1", "new-head-p1", "more-p1"]);
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(1);
	});

	test("(p2) a replacement with the same first 4,096 bytes (new inode) keeps its offset", async () => {
		await seed({ id: "p2-1" });
		const file = fx.claudeFile("p2-1");
		const first = claudeAssistantLine(`p2-first-${"z".repeat(5000)}`);
		writeLines(file, first);
		const w = worker();
		await w.tick();
		unlinkSync(file);
		writeLines(file, first, claudeAssistantLine("appended-p2"));
		await w.tick();
		const found = await texts("p2-1");
		expect(found.length).toBe(2);
		expect(found[1]).toBe("appended-p2");
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(0);
	});

	test("(p2b) a rewrite in place (same inode, a different head) resets to 0", async () => {
		await seed({ id: "p2b-1" });
		const file = fx.claudeFile("p2b-1");
		writeLines(file, claudeAssistantLine("before-p2b"));
		const w = worker();
		await w.tick();
		const before = await cursor("p2b-1");
		writeLines(file, claudeAssistantLine("after-p2b-rewritten"), claudeAssistantLine("tail-p2b"));
		await w.tick();
		const after = await cursor("p2b-1");
		expect(after?.fileIno).toBe(before?.fileIno ?? "x");
		expect(await texts("p2b-1")).toEqual(["before-p2b", "after-p2b-rewritten", "tail-p2b"]);
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(1);
	});

	test("(p2c) a changed dev/ino with an unchanged head (a simulated remount) keeps its offset", async () => {
		await seed({ id: "p2c-1" });
		const file = fx.claudeFile("p2c-1");
		const one = claudeAssistantLine("one-p2c");
		writeLines(file, one);
		const rec = recordingFs();
		let shift = 0n;
		const shifted: TranscriptFs = {
			...rec.fs,
			lstat: async (p) => {
				const st = await rec.fs.lstat(p);
				return { ...st, ino: st.ino + shift, isFile: () => st.isFile(), uid: st.uid };
			},
			fstat: async (h) => {
				const st = await rec.fs.fstat(h);
				return { ...st, ino: st.ino + shift, isFile: () => st.isFile(), uid: st.uid };
			},
		};
		const w = worker({ fs: shifted });
		await w.tick();
		const first = await cursor("p2c-1");
		shift = 1000n;
		writeLines(file, one, claudeAssistantLine("two-p2c"));
		await w.tick();
		const second = await cursor("p2c-1");
		expect(await texts("p2c-1")).toEqual(["one-p2c", "two-p2c"]);
		expect(second?.fileIno).not.toBe(first?.fileIno ?? "");
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(0);
	});

	test("(p2d) a file under 4,096 bytes that grows by appending keeps its offset, and its stored head widens", async () => {
		await seed({ id: "p2d-1" });
		const file = fx.claudeFile("p2d-1");
		const one = claudeAssistantLine("one-p2d");
		writeLines(file, one);
		const w = worker();
		await w.tick();
		const narrow = (await cursor("p2d-1"))?.headLen ?? 0;
		expect(narrow).toBe(one.length);
		writeLines(file, one, claudeAssistantLine("two-p2d"));
		await w.tick();
		expect(await texts("p2d-1")).toEqual(["one-p2d", "two-p2d"]);
		expect((await cursor("p2d-1"))?.headLen ?? 0).toBeGreaterThan(narrow);
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(0);
	});

	test("(p3) truncation resets", async () => {
		await seed({ id: "p3-1" });
		const file = fx.claudeFile("p3-1");
		const one = claudeAssistantLine("one-p3");
		writeLines(file, one, claudeAssistantLine("two-p3"));
		const w = worker();
		await w.tick();
		truncateSync(file, one.length);
		await w.tick();
		expect(w.getStatus({ manage: false }).counts.identityResets).toBe(1);
		expect((await cursor("p3-1"))?.byteOffset).toBe(one.length);
	});

	test("(p4) a legacy metadata cursor mid-file adopts the identity and yields no duplicates", async () => {
		const one = claudeAssistantLine("one-p4");
		const two = claudeAssistantLine("two-p4");
		await seed({ id: "p4-1", metadata: { transcriptCursor: { offset: one.length } } });
		writeLines(fx.claudeFile("p4-1"), one, two);
		const w = worker();
		await w.tick();
		expect(await texts("p4-1")).toEqual(["two-p4"]);
		const row = await cursor("p4-1");
		expect(row?.headHash).toBeTruthy();
		expect(row?.fileIno).toBeTruthy();
		expect(row?.byteOffset).toBe(one.length + two.length);
		await w.tick();
		expect(await texts("p4-1")).toEqual(["two-p4"]);
	});
});

async function seedMany(prefix: string, count: number, paths: (id: string) => string | null) {
	const ids: string[] = [];
	const start = now;
	for (let from = 0; from < count; from += 50) {
		const values = [];
		for (let i = from; i < Math.min(count, from + 50); i++) {
			const id = `${prefix}-${String(i).padStart(3, "0")}`;
			ids.push(id);
			values.push({
				sessionId: id,
				displayName: id,
				agentType: "claude_code" as const,
				status: "active",
				transcriptPath: paths(id),
				cwd: join(fx.home, "work"),
				// Higher index, newer activity.
				lastActivityAt: new Date(start - (count - i) * 1000).toISOString(),
				metadata: {},
			});
		}
		await getDb().insert(sessions).values(values);
	}
	return ids;
}

describe("fairness: the hot queue and the sweep", () => {
	test("(q) 51 sessions in the hot queue are all served within 26 ticks, across rebuilds", async () => {
		const ids = await seedMany("q", 51, (id) => fx.claudeFile(id));
		for (const id of ids) writeLines(fx.claudeFile(id), claudeAssistantLine(`first-${id}`));
		const w = worker({ random: () => 0 });
		const servedAt = new Map<string, number>();
		for (let tick = 1; tick <= 26; tick++) {
			await w.tick();
			for (const id of ids) {
				if (!servedAt.has(id) && (await texts(id)).length > 0) servedAt.set(id, tick);
			}
		}
		expect(servedAt.size).toBe(51);
		const highest = [...ids].sort().at(-1) as string;
		// Served after the second rebuild (which is before tick 11), proving servePosition carried over.
		expect(servedAt.get(highest)).toBeGreaterThanOrEqual(11);
		expect(Math.max(...servedAt.values())).toBeLessThanOrEqual(26);
	});

	test("(q2) excluded and rejected rows spend no slot; backed-off ones are passed over", async () => {
		const w = await warmedWorker();
		const ids = await seedMany("q2", 4, (id) => fx.claudeFile(id));
		writeLines(fx.claudeFile(ids[3]), claudeAssistantLine("sentinel-q2"));
		const now0 = new Date(now).toISOString();
		await getDb()
			.insert(transcriptCursors)
			.values([
				{ sessionId: ids[0], state: "excluded", updatedAt: now0 },
				{ sessionId: ids[1], state: "rejected", rejectReason: "outside_root", updatedAt: now0 },
			]);
		await w.tick();
		expect(await texts(ids[3])).toEqual(["sentinel-q2"]);

		// Backed-off sessions are passed over for free: three of them, then a fourth that is allowed.
		await getDb().delete(sessions);
		const more = await seedMany("q2b", 4, (id) => fx.claudeFile(id));
		const w2 = worker();
		await w2.tick(); // the three after the seeded id miss and back off; the budget is spent
		// The walk starts after the seeded first id, so the first id is the one left over for tick two.
		writeLines(fx.claudeFile(more[0]), claudeAssistantLine("sentinel-q2b"));
		const missingBefore = w2.getStatus({ manage: false }).counts.operational.missing;
		await w2.tick();
		expect(await texts(more[0])).toEqual(["sentinel-q2b"]);
		expect(w2.getStatus({ manage: false }).counts.operational.missing).toBe(missingBefore);
	});

	test("(r2) 500 excluded rows and 1 allowed: the allowed one is served in the first rebuild", async () => {
		const w = await warmedWorker();
		const ids = await seedMany("r2", 501, (id) => fx.claudeFile(id));
		const allowed = ids[500];
		writeLines(fx.claudeFile(allowed), claudeAssistantLine("sentinel-r2"));
		const stamp = new Date(now).toISOString();
		for (let from = 0; from < 500; from += 100) {
			await getDb()
				.insert(transcriptCursors)
				.values(
					ids.slice(from, from + 100).map((sessionId) => ({
						sessionId,
						state: "excluded",
						updatedAt: stamp,
					})),
				);
		}
		await w.tick();
		expect(await texts(allowed)).toEqual(["sentinel-r2"]);
	});
});

describe("fairness over 600 sessions", () => {
	let ids: string[] = [];

	beforeEach(async () => {
		// 600 sessions whose files don't exist: each is judged once (missing) and backs off under a frozen clock.
		ids = await seedMany("r", 600, (id) => fx.claudeFile(id));
	});

	async function runTicks(
		w: TranscriptSyncWorker,
		ticks: number,
		served: Set<string>,
		rec: { realpaths: string[] },
	) {
		for (let i = 0; i < ticks; i++) {
			await w.tick();
			for (const path of rec.realpaths.splice(0)) {
				if (path.endsWith(".jsonl")) served.add(basename(path, ".jsonl"));
			}
		}
	}

	test("(r) every one of 600 is served within 610 ticks, and the oldest, still writing, is synced", async () => {
		const sorted = [...ids].sort();
		const oldest = ids[0]; // oldest activity
		writeLines(fx.claudeFile(oldest), claudeAssistantLine("sentinel-r"));
		const rec = recordingFs();
		const w = worker({ fs: rec.fs, random: () => 0.5 });
		const served = new Set<string>();
		await runTicks(w, 610, served, rec);
		expect(new Set(sorted)).toEqual(served);
		expect(await texts(oldest)).toEqual(["sentinel-r"]);
	}, 120_000);

	test("(r3) two seeded random starts begin at different ids, and the second still serves all 600 within 610 ticks", async () => {
		const sorted = [...ids].sort();
		const startA = new TranscriptSyncWorker({
			env: { ...BLANK_ENV },
			home: fx.home,
			setting: () => "on",
			clock,
			random: () => 0.25,
			containerProbe: () => false,
			fs: recordingFs().fs,
		});
		await startA.tick();
		const seededA = sorted[Math.floor(0.25 * 600)];
		// The first sweep batch begins after the seeded id: its last row is 10 past it.
		expect(startA.positions().sweepCursor).toBe(sorted[Math.floor(0.25 * 600) + 10]);
		expect(sorted.indexOf(seededA)).toBe(150);
		for (let i = 0; i < 299; i++) await startA.tick();
		startA.stop();

		const rec = recordingFs();
		const startB = worker({ fs: rec.fs, random: () => 0.75 });
		await startB.tick();
		expect(startB.positions().sweepCursor).toBe(sorted[Math.floor(0.75 * 600) + 10]);
		expect(startB.positions().sweepCursor).not.toBe(startA.positions().sweepCursor);
		const served = new Set<string>();
		for (const path of rec.realpaths.splice(0)) {
			if (path.endsWith(".jsonl")) served.add(basename(path, ".jsonl"));
		}
		await runTicks(startB, 609, served, rec);
		expect(new Set(sorted)).toEqual(served);
	}, 120_000);
});

describe("the switch, the mode and the logs", () => {
	test("(s) off reads nothing and says so before any tick", async () => {
		await seed({ id: "s-1" });
		writeLines(fx.claudeFile("s-1"), claudeAssistantLine("never-s"));
		const w = worker({ setting: () => "off" });
		expect(w.getStatus({ manage: false })).toMatchObject({
			setting: "off",
			active: false,
			reason: "off",
		});
		await w.tick();
		expect(await texts("s-1")).toEqual([]);
	});

	test("(s) auto in team mode reads nothing; a mode that throws counts as team; solo reads; on reads in team", async () => {
		await seed({ id: "s-2" });
		writeLines(fx.claudeFile("s-2"), claudeAssistantLine("sentinel-s2"));
		const team = worker({ setting: () => "auto", mode: async () => "team" });
		await team.tick();
		expect(await texts("s-2")).toEqual([]);
		expect(team.getStatus({ manage: false })).toMatchObject({ active: false, reason: "team_mode" });

		const throwing = worker({
			setting: () => "auto",
			mode: async () => {
				throw new Error("db down");
			},
		});
		await throwing.tick();
		expect(await texts("s-2")).toEqual([]);
		expect(throwing.getStatus({ manage: false }).reason).toBe("team_mode");

		const unknown = worker({ setting: () => "auto", mode: async () => "weird" });
		await unknown.tick();
		expect(await texts("s-2")).toEqual([]);

		const solo = worker({ setting: () => "auto", mode: async () => "solo" });
		await solo.tick();
		expect(await texts("s-2")).toEqual(["sentinel-s2"]);
		expect(solo.getStatus({ manage: false })).toMatchObject({ active: true });

		await seed({ id: "s-3" });
		writeLines(fx.claudeFile("s-3"), claudeAssistantLine("sentinel-s3"));
		const forced = worker({ setting: () => "on", mode: async () => "team" });
		await forced.tick();
		expect(await texts("s-3")).toEqual(["sentinel-s3"]);
	});

	async function rejectedSessions(count: number) {
		const stray = join(fx.home, "stray");
		mkdirSync(stray, { recursive: true });
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			const id = `t-${String(i).padStart(3, "0")}`;
			ids.push(id);
			await seed({ id, path: join(stray, `${id}.jsonl`) });
		}
		return ids;
	}

	function captureWarnings() {
		const lines: string[] = [];
		const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		return { lines, restore: () => spy.mockRestore() };
	}

	test("(t) one line per session, suppression after 50 an hour with one summary line", async () => {
		await rejectedSessions(60);
		const cap = captureWarnings();
		try {
			const w = worker();
			await w.tick();
			const rejected = cap.lines.filter((l) => l.includes('"transcript_path_rejected"'));
			expect(rejected.length).toBe(50);
			expect(cap.lines.some((l) => l.includes("suppressed"))).toBe(false);
			now += 3_600_001;
			await w.tick();
			const summary = cap.lines.filter((l) => l.includes("transcript_path_rejected_suppressed"));
			expect(summary.length).toBe(1);
			expect(JSON.parse(summary[0]).count).toBe(10);
		} finally {
			cap.restore();
		}
	});

	test("(t) the one-per-session memory is bounded and forgets the oldest first", async () => {
		const ids = await rejectedSessions(5);
		const cap = captureWarnings();
		try {
			const env: Record<string, string> = { ...BLANK_ENV };
			const w = worker({ mapLimit: 3, env });
			await w.tick();
			expect(cap.lines.length).toBe(5);
			// The roots change, so the rejected rows are judged again.
			env.CLAUDE_CONFIG_DIR = join(fx.home, "cfg");
			mkdirSync(join(env.CLAUDE_CONFIG_DIR, "projects"), { recursive: true });
			now += 61_000;
			await w.tick();
			const again = cap.lines.slice(5).map((l) => JSON.parse(l).sessionId);
			// The two forgotten ids log again; with room for three, cycling five evicts the rest in turn.
			expect(again).toContain(ids[0]);
			expect(again).toContain(ids[1]);
			expect(again.length).toBeLessThanOrEqual(5);
		} finally {
			cap.restore();
		}
	});
});

describe("(u) rules_home_mismatch", () => {
	test("present with rules none, a root existing and a container marker", async () => {
		const w = worker({ containerProbe: () => true });
		await w.tick();
		expect(w.getStatus({ manage: false }).warning).toBe("rules_home_mismatch");
	});

	test("absent on the same setup without a container marker", async () => {
		const w = worker({ containerProbe: () => false });
		await w.tick();
		expect(w.getStatus({ manage: false }).warning).toBeUndefined();
	});

	test("absent when a rules file exists", async () => {
		writeRules(join(fx.home, "unrelated"));
		const w = worker({ containerProbe: () => true });
		await w.tick();
		expect(w.getStatus({ manage: false })).toMatchObject({ rules: "ok" });
		expect(w.getStatus({ manage: false }).warning).toBeUndefined();
	});

	test("present with KUBERNETES_SERVICE_HOST set and the default probe", async () => {
		const w = new TranscriptSyncWorker({
			env: { ...BLANK_ENV, KUBERNETES_SERVICE_HOST: "10.0.0.1" },
			home: fx.home,
			setting: () => "on",
			clock,
		});
		await w.tick();
		expect(w.getStatus({ manage: false }).warning).toBe("rules_home_mismatch");
	});
});

describe("M1 rules_unverifiable", () => {
	const w = (setting: "auto" | "on") =>
		worker({ setting: () => setting, containerProbe: () => true, mode: async () => "solo" });

	test("auto stays off, reads nothing, and says why", async () => {
		const id = "m1-auto";
		writeLines(fx.claudeFile(id), claudeAssistantLine("m1-auto-sentinel"));
		await seed({ id });
		const sync = w("auto");
		expect(await sync.tick()).toBe(0);
		const status = sync.getStatus({ manage: false });
		expect(status).toMatchObject({ active: false, reason: "rules_unverifiable" });
		expect(status.warning).toBe("rules_home_mismatch");
		expect(await texts(id)).toEqual([]);
	});

	test("an explicit on syncs, with the warning still shown", async () => {
		const id = "m1-on";
		writeLines(fx.claudeFile(id), claudeAssistantLine("m1-on-sentinel"));
		await seed({ id });
		const sync = w("on");
		await sync.tick();
		const status = sync.getStatus({ manage: false });
		expect(status.active).toBe(true);
		expect(status.reason).toBeUndefined();
		expect(status.warning).toBe("rules_home_mismatch");
		expect(await texts(id)).toContain("m1-on-sentinel");
	});
});

describe("L1 rulesHome and team mode", () => {
	test("an admin sees rulesHome, except while the reason is team_mode", async () => {
		const team = worker({ setting: () => "auto", mode: async () => "team" });
		await team.tick();
		const hidden = team.getStatus({ manage: true });
		expect(hidden.reason).toBe("team_mode");
		expect(hidden.rulesHome).toBeUndefined();
		const solo = worker({ setting: () => "auto", mode: async () => "solo" });
		await solo.tick();
		expect(solo.getStatus({ manage: true }).rulesHome).toBe(fx.home);
	});
});

describe("status", () => {
	test("rulesHome is shown to a manage caller only", async () => {
		const w = worker();
		await w.tick();
		expect(w.getStatus({ manage: true }).rulesHome).toBe(fx.home);
		expect(w.getStatus({ manage: false }).rulesHome).toBeUndefined();
	});
});

// keep the fs helpers referenced for tests that need them directly
void [closeSync, openSync, writeSync];
