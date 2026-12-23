/**
 * The relay's Claude transcript usage reader (AGEN-164): path and exclusion rules, the cursor start, the
 * capability cache, answers and backoff, the gate right before a send, the sweep (across a restart too).
 * Every case has its own temp account home, state dir and transcript.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type RelayModule = typeof import("./relay.ts");
let loaded: RelayModule | undefined;
async function mod(): Promise<RelayModule> {
	loaded ??= await import("./relay.ts?module");
	return loaded;
}

const FIXTURE = readFileSync(
	join(import.meta.dir, "../src/shared/__fixtures__/claude-transcript-2.1.319/usage.jsonl"),
	"utf-8",
);
const SID = "3f76a76f-e943-483a-a782-3c77e9b8655a";
const KEY = "ap_TESTKEY_usage_0123456789";

let root: string;
let home: string;
let stateDir: string;
let projectDir: string;
let transcript: string;
let work: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "ap-relay-usage-")));
	home = join(root, "home");
	stateDir = join(root, "state");
	work = join(root, "work", "project");
	projectDir = join(home, ".claude", "projects", "proj");
	for (const d of [home, stateDir, projectDir, work]) mkdirSync(d, { recursive: true });
	transcript = join(projectDir, `${SID}.jsonl`);
	writeFileSync(transcript, FIXTURE.replaceAll("/work/project", work));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Call = { url: string; body: any };
function server(
	opts: { retry?: boolean; status?: number; capability?: unknown; retryAfter?: string } = {},
) {
	const calls: Call[] = [];
	let down = false;
	const state = { ...opts };
	const fetchSpy = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (down) throw new Error("network down");
		if (url.endsWith("/api/v1/capabilities")) {
			if (state.capability === 404) return new Response("{}", { status: 404 });
			return Response.json({ features: { sessionUsage: state.capability ?? true } });
		}
		calls.push({ url, body: JSON.parse(String(init?.body ?? "null")) });
		if (state.status && state.status !== 200) {
			return new Response("{}", {
				status: state.status,
				headers: state.retryAfter ? { "Retry-After": state.retryAfter } : {},
			});
		}
		return Response.json({ ok: true, recorded: 1, retry: state.retry ?? false });
	}) as unknown as typeof fetch;
	return {
		calls,
		fetchSpy,
		state,
		setDown: (v: boolean) => {
			down = v;
		},
	};
}

async function ctxFor(fetchSpy: typeof fetch, clock: { t: number } = { t: Date.now() }) {
	const R = await mod();
	const ctx = R.createRelayContext(
		{
			remoteUrl: "http://upstream.invalid",
			apiKey: KEY,
			port: 0,
			codexNamePolicy: "codex",
			stateDir,
			configPath: null,
		},
		{
			env: { HOME: home },
			scriptPath: join(import.meta.dir, "relay.ts"),
			log: () => {},
			fetch: fetchSpy,
			now: () => clock.t,
			accountHome: () => home,
		} as never,
	);
	return { ctx, R, clock };
}

const hook = (event: string, extra: Record<string, unknown> = {}) => ({
	hook_event_name: event,
	session_id: SID,
	transcript_path: transcript,
	cwd: work,
	...extra,
});

async function ready(s: ReturnType<typeof server>, clock = { t: Date.now() }) {
	const c = await ctxFor(s.fetchSpy, clock);
	await c.R.checkCapabilitiesTick(c.ctx);
	return c;
}

function writeRules(lines: string[]) {
	const dir = join(home, ".agentpulse");
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o700);
	const file = join(dir, "exclude");
	writeFileSync(file, `${lines.join("\n")}\n`);
	chmodSync(file, 0o600);
}

const totals = (call: Call | undefined) =>
	Object.fromEntries(
		(call?.body.usage.models as any[]).map((m) => [m.model, [m.input, m.cachedInput, m.output]]),
	);

describe("reading and posting", () => {
	test("a startup session counts the whole file; the second model's row is exact; the sentinel never leaves", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		await R.noteUsageHook(ctx, hook("Stop"));
		expect(s.calls.length).toBe(1);
		expect(s.calls[0]?.url.endsWith("/api/v1/hooks/usage")).toBe(true);
		const models = s.calls[0]?.body.usage.models as any[];
		const opus = models.find((m) => m.model === "claude-opus-5");
		expect(opus).toMatchObject({
			input: 10,
			cacheWrite5m: 2000,
			cacheWrite1h: 500,
			output: 90,
			runKey: "transcript",
		});
		expect(JSON.stringify(s.calls[0]?.body)).not.toContain("AP_SENTINEL");
		expect(s.calls[0]?.body.usage).toMatchObject({
			agent: "claude_code",
			accounting: "anthropic",
			merge: "cumulative",
		});
	});

	test("a resumed session counts only what is written after it was first seen (prior usage gives 0)", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "resume" }));
		await R.noteUsageHook(ctx, hook("Stop"));
		expect(s.calls.length).toBe(0);
		const extra = JSON.parse(FIXTURE.trim().split("\n").at(-1) as string);
		extra.requestId = "req_new";
		appendFileSync(transcript, `${JSON.stringify(extra)}\n`);
		ctx.state.usage.sessions.get(SID)!.lastPostAtMs = 0;
		await R.noteUsageHook(ctx, hook("Stop"));
		expect(s.calls.length).toBe(1);
		expect(totals(s.calls[0])["claude-opus-5"]?.[2]).toBe(90);
	});

	test("a session first seen on Stop is treated as a resume", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("Stop"));
		expect(s.calls.length).toBe(0);
	});

	test("no sessionUsage capability means no read and no post; a 404 turns it off at once; failures keep it for 2 h", async () => {
		const off = server({ capability: false });
		const a = await ready(off);
		await a.R.noteUsageHook(a.ctx, hook("SessionStart", { source: "startup" }));
		await a.R.noteUsageHook(a.ctx, hook("SessionEnd"));
		expect(off.calls.length).toBe(0);
		expect(a.ctx.state.usage.sessions.size).toBe(0);

		const s = server();
		const clock = { t: Date.now() };
		const { ctx, R } = await ready(s, clock);
		s.setDown(true);
		await R.checkCapabilitiesTick(ctx);
		clock.t += 3_600_000;
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		expect(ctx.state.usage.sessions.size).toBe(1);
		clock.t += 3_600_001;
		await R.postUsage(ctx, SID);
		s.setDown(false);
		expect(s.calls.length).toBe(0);
		s.state.capability = 404;
		await R.checkCapabilitiesTick(ctx);
		await R.postUsage(ctx, SID);
		expect(s.calls.length).toBe(0);
	});
});

describe("path rules", () => {
	async function expectRefused(path: string, payloadExtra: Record<string, unknown> = {}) {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, {
			...hook("SessionStart", { source: "startup" }),
			transcript_path: path,
			...payloadExtra,
		});
		await R.noteUsageHook(ctx, { ...hook("SessionEnd"), transcript_path: path });
		expect(s.calls.length).toBe(0);
	}

	test("a link, a file outside the root and another session's basename are each refused", async () => {
		const link = join(projectDir, `${SID}.jsonl`);
		rmSync(link);
		const real = join(root, "elsewhere.jsonl");
		writeFileSync(real, FIXTURE);
		symlinkSync(real, link);
		await expectRefused(link);

		const outside = join(root, `${SID}.jsonl`);
		writeFileSync(outside, FIXTURE);
		await expectRefused(outside);

		const other = join(projectDir, "another-session.jsonl");
		writeFileSync(other, FIXTURE);
		await expectRefused(other);
	});

	test("a directory where the file should be is refused (not a regular file)", async () => {
		const dir = join(projectDir, "d", `${SID}.jsonl`);
		mkdirSync(dir, { recursive: true });
		await expectRefused(dir);
	});

	test("a different path for a known session is refused", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		const second = join(home, ".claude", "projects", "proj2");
		mkdirSync(second, { recursive: true });
		writeFileSync(join(second, `${SID}.jsonl`), FIXTURE);
		await R.noteUsageHook(ctx, {
			...hook("SessionEnd"),
			transcript_path: join(second, `${SID}.jsonl`),
		});
		// the bound path is the one read; the other is never opened
		expect(ctx.state.usage.sessions.get(SID)?.path).toBe(transcript);
	});

	test("a device or inode swap after binding is refused", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		rmSync(transcript);
		writeFileSync(transcript, FIXTURE);
		const bound = ctx.state.usage.sessions.get(SID)!;
		bound.ino = bound.ino + 12345;
		await R.noteUsageHook(ctx, hook("SessionEnd"));
		expect(s.calls.length).toBe(0);
	});

	test("a line whose cwd an exclude rule covers stops the session for good", async () => {
		writeRules([work]);
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, {
			...hook("SessionStart", { source: "startup" }),
			cwd: join(root, "other"),
		});
		await R.noteUsageHook(ctx, hook("SessionEnd", { cwd: join(root, "other") }));
		expect(s.calls.length).toBe(0);
		expect(ctx.state.usage.sessions.has(SID)).toBe(false);
	});
});

describe("answers and backoff", () => {
	async function started(s: ReturnType<typeof server>, clock = { t: Date.now() }) {
		const c = await ready(s, clock);
		await c.R.noteUsageHook(c.ctx, hook("SessionStart", { source: "startup" }));
		await c.R.noteUsageHook(c.ctx, hook("Stop"));
		return { ...c, clock };
	}

	test("retry:true backs off from 30 s and doubles; acked moves only on retry:false", async () => {
		const s = server({ retry: true });
		const { ctx, R, clock } = await started(s);
		const entry = ctx.state.usage.sessions.get(SID)!;
		expect(entry.acked).toBe("[]");
		expect(entry.backoffUntilMs - clock.t).toBe(30_000);
		clock.t += 30_000;
		await R.postUsage(ctx, SID);
		expect(entry.backoffUntilMs - clock.t).toBe(60_000);
		s.state.retry = false;
		clock.t += 60_000;
		await R.postUsage(ctx, SID);
		expect(entry.acked).toBe(entry.last);
		expect(s.calls.length).toBe(3);
	});

	test("a 429 waits Retry-After times [1, 1.2]", async () => {
		const s = server({ status: 429, retryAfter: "100" });
		const { ctx, clock } = await started(s);
		const wait = ctx.state.usage.sessions.get(SID)!.backoffUntilMs - clock.t;
		expect(wait).toBeGreaterThanOrEqual(100_000);
		expect(wait).toBeLessThanOrEqual(120_000);
	});

	test("another status waits 60 s from the failure", async () => {
		const s = server({ status: 500 });
		const { ctx, clock } = await started(s);
		expect(ctx.state.usage.sessions.get(SID)!.backoffUntilMs - clock.t).toBe(60_000);
	});
});

describe("the gate just before the send, and the sweep", () => {
	test("a rule added after the read stops the post, and the state is gone for good", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		ctx.state.usage.sessions.get(SID)!.lastPostAtMs = ctx.now();
		await R.noteUsageHook(ctx, hook("Stop"));
		expect(s.calls.length).toBe(0);
		ctx.state.localSessions.set(SID, {
			cwd: work,
			agentType: "claude_code",
			seenAt: new Date().toISOString(),
		});
		writeRules([work]);
		await R.postUsage(ctx, SID);
		expect(s.calls.length).toBe(0);
		expect(ctx.state.usage.sessions.has(SID)).toBe(false);
	});

	test("the sweep delivers a final post that got no answer, and again after a restart", async () => {
		const s = server();
		const clock = { t: Date.now() };
		const first = await ready(s, clock);
		await first.R.noteUsageHook(first.ctx, hook("SessionStart", { source: "startup" }));
		s.setDown(true);
		await first.R.noteUsageHook(first.ctx, hook("SessionEnd"));
		expect(s.calls.length).toBe(0);
		const saved = JSON.parse(readFileSync(join(stateDir, "usage-cursors.json"), "utf-8"));
		expect(saved.sessions[SID].acked).toBe("[]");
		expect(JSON.stringify(saved)).not.toContain("AP_SENTINEL");

		// restart: a new context from the file; the network returns
		s.setDown(false);
		clock.t += 3_600_000;
		const second = await ready(s, clock);
		await second.R.sweepPendingUsageTick(second.ctx);
		expect(s.calls.length).toBe(1);
		const entry = second.ctx.state.usage.sessions.get(SID)!;
		expect(entry.acked).toBe(entry.last);
		expect(totals(s.calls[0])["claude-haiku-5-5"]).toEqual([10, 1200, 100]);
	});

	test("the sweep sends nothing while the capability is off, and caps at 20 sessions a run", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		const template = ctx.state.usage.sessions.get(SID)!;
		template.last = JSON.stringify([
			{
				model: "m",
				runKey: "transcript",
				input: 1,
				cachedInput: 0,
				cacheWrite5m: 0,
				cacheWrite1h: 0,
				output: 1,
			},
		]);
		for (let i = 0; i < 25; i++) {
			ctx.state.usage.sessions.set(`s${i}`, {
				...template,
				path: join(projectDir, `s${i}.jsonl`),
				lastUsedAtMs: ctx.now() - 10_000 + i,
			});
		}
		ctx.state.usage.capability = { on: false, okAtMs: ctx.now() };
		await R.sweepPendingUsageTick(ctx);
		expect(s.calls.length).toBe(0);
		ctx.state.usage.capability = { on: true, okAtMs: ctx.now() };
		await R.sweepPendingUsageTick(ctx);
		expect(s.calls.length).toBe(20);
	});

	test("an entry unused for 7 days is dropped and counted", async () => {
		const s = server();
		const clock = { t: Date.now() };
		const { ctx, R } = await ready(s, clock);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		clock.t += 7 * 24 * 3_600_000 + 1;
		await R.checkCapabilitiesTick(ctx);
		await R.sweepPendingUsageTick(ctx);
		expect(ctx.state.usage.sessions.size).toBe(0);
		expect(ctx.state.usage.expired).toBe(1);
	});

	test("corrupt state starts fresh", async () => {
		writeFileSync(join(stateDir, "usage-cursors.json"), "{not json");
		const s = server();
		const { ctx, R } = await ready(s);
		await R.sweepPendingUsageTick(ctx);
		expect(ctx.state.usage.sessions.size).toBe(0);
	});
});

describe("long lines and sweep turns", () => {
	test("a line over 1 MiB that is not usage is skipped in bounded chunks, the cursor persists, and the usage after it counts", async () => {
		const huge = `${JSON.stringify({ type: "user", sessionId: SID, message: { content: "x".repeat(1_600_000) } })}\n`;
		writeFileSync(transcript, huge + FIXTURE.replaceAll("/work/project", work));
		const s = server();
		const clock = { t: Date.now() };
		const { ctx, R } = await ready(s, clock);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		await R.noteUsageHook(ctx, hook("Stop"));
		const entry = ctx.state.usage.sessions.get(SID)!;
		expect(entry.skipping).toBe(true);
		expect(entry.cursor).toBe(1024 * 1024);
		expect(s.calls.length).toBe(0);
		const saved = JSON.parse(readFileSync(join(stateDir, "usage-cursors.json"), "utf-8"));
		expect(saved.sessions[SID].cursor).toBe(1024 * 1024);
		await R.sweepPendingUsageTick(ctx);
		expect(entry.skipping).toBeFalsy();
		expect(s.calls.length).toBe(1);
		expect(totals(s.calls[0])["claude-haiku-5-5"]).toEqual([10, 1200, 100]);
		expect(JSON.stringify(s.calls[0]?.body)).not.toContain("xxxxxxxx");
	});

	test("an oversized line whose newline lands a few bytes before a chunk end keeps the partial line after it", async () => {
		const MAX = 1024 * 1024;
		const target = 2 * MAX - 3;
		const make = (n: number) =>
			JSON.stringify({ type: "user", sessionId: SID, message: { content: "x".repeat(n) } });
		let n = target - 100;
		while (Buffer.byteLength(make(n)) < target) n++;
		const huge = make(n);
		expect(Buffer.byteLength(huge)).toBe(target);
		writeFileSync(transcript, `${huge}\n${FIXTURE.replaceAll("/work/project", work)}`);
		const s = server();
		const clock = { t: Date.now() };
		const { ctx, R } = await ready(s, clock);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		await R.noteUsageHook(ctx, hook("Stop"));
		await R.sweepPendingUsageTick(ctx);
		await R.sweepPendingUsageTick(ctx);
		const entry = ctx.state.usage.sessions.get(SID)!;
		expect(entry.skipping).toBeFalsy();
		expect(s.calls.length).toBeGreaterThanOrEqual(1);
		expect(totals(s.calls.at(-1) as never)["claude-haiku-5-5"]).toEqual([10, 1200, 100]);
	});

	test("a restart after a skip-only sweep does not read the skipped chunk again", async () => {
		const huge = `${JSON.stringify({ type: "user", sessionId: SID, message: { content: "x".repeat(2_600_000) } })}\n`;
		writeFileSync(transcript, huge);
		const s = server();
		const clock = { t: Date.now() };
		const first = await ready(s, clock);
		await first.R.noteUsageHook(first.ctx, hook("SessionStart", { source: "startup" }));
		await first.R.sweepPendingUsageTick(first.ctx);
		const afterSweep = first.ctx.state.usage.sessions.get(SID)!.cursor;
		expect(afterSweep).toBeGreaterThan(0);
		const saved = JSON.parse(readFileSync(join(stateDir, "usage-cursors.json"), "utf-8"));
		expect(saved.sessions[SID].cursor).toBe(afterSweep);
		expect(saved.sessions[SID].skipping).toBe(true);
		const second = await ready(s, clock);
		await second.R.sweepPendingUsageTick(second.ctx);
		const resumed = second.ctx.state.usage.sessions.get(SID)!;
		expect(resumed.cursor).toBeGreaterThan(afterSweep);
	});

	test("the sweep opens at most 20 transcripts a run, and the rest are read on the later runs", async () => {
		const s = server();
		const { ctx, R } = await ready(s);
		await R.noteUsageHook(ctx, hook("SessionStart", { source: "startup" }));
		const template = ctx.state.usage.sessions.get(SID)!;
		for (let i = 0; i < 30; i++) {
			const id = `tail-${i}`;
			const file = join(projectDir, `${id}.jsonl`);
			writeFileSync(file, "");
			ctx.state.usage.sessions.set(id, {
				...template,
				path: file,
				cursor: 0,
				ino: 0,
				dev: 0,
				acc: null,
				last: "[]",
				acked: "[]",
			});
		}
		ctx.state.usage.sessions.delete(SID);
		await R.sweepPendingUsageTick(ctx);
		const readOnce = [...ctx.state.usage.sessions].filter(
			([, e]) => e.lastReadAtMs !== undefined,
		).length;
		expect(readOnce).toBe(20);
		await R.sweepPendingUsageTick(ctx);
		const readTwice = [...ctx.state.usage.sessions].filter(
			([, e]) => e.lastReadAtMs !== undefined,
		).length;
		expect(readTwice).toBe(30);
	});
});

describe("the relay's own HTTP surface", () => {
	test("a local client posting /api/v1/hooks/usage to the relay is answered 200 and nothing is sent or queued", async () => {
		const s = server();
		const R = await mod();
		const relay = await R.startRelay(
			{
				remoteUrl: "http://upstream.invalid",
				apiKey: KEY,
				port: 0,
				codexNamePolicy: "codex",
				stateDir,
				configPath: null,
			},
			{
				timers: false,
				env: { HOME: home },
				scriptPath: join(import.meta.dir, "relay.ts"),
				log: () => {},
				fetch: s.fetchSpy,
				accountHome: () => home,
			} as never,
		);
		try {
			const res = await fetch(`http://127.0.0.1:${relay.port}/api/v1/hooks/usage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ session_id: SID, usage: { v: 1 } }),
			});
			expect(res.status).toBe(200);
			expect(s.calls.length).toBe(0);
		} finally {
			await relay.stop();
		}
	});
});
