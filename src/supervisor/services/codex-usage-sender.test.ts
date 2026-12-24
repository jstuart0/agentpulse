/** The usage sender's bounds and answers (AGEN-164): redirects, 429, in-flight and per-pass caps, backoff, memory. */
import { describe, expect, test } from "bun:test";
import {
	USAGE_POSTS_IN_FLIGHT_MAX,
	USAGE_POSTS_PER_PASS_MAX,
	USAGE_POST_BACKOFF_MAX_MS,
	USAGE_SENDER_SESSIONS_MAX,
	createUsageSender,
} from "./codex-usage-sender.js";

const ENTRIES = [{ model: "gpt-5.5", runKey: "thread", input: 1, cachedInput: 0, output: 1 }];
const MORE = [{ model: "gpt-5.5", runKey: "thread", input: 2, cachedInput: 0, output: 1 }];

function make(respond: () => Promise<Response> | Response) {
	let t = 1_000_000;
	const seen: { url: string; init?: RequestInit }[] = [];
	const gates: Array<() => void> = [];
	const sender = createUsageSender({
		serverUrl: "http://server.test",
		apiKey: "secret-key",
		now: () => t,
		jitter: () => 1,
		fetchImpl: async (url, init) => {
			seen.push({ url: String(url), init });
			return respond();
		},
	});
	return {
		sender,
		seen,
		gates,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

describe("answers", () => {
	test("a 302 is never followed, reads as a failure, and backs the session off 30 s", async () => {
		const h = make(
			() => new Response(null, { status: 302, headers: { Location: "http://evil.test/" } }),
		);
		h.sender.offer("s1", ENTRIES, true);
		await h.sender.idle();
		expect(h.seen.length).toBe(1);
		expect(h.seen[0]?.init?.redirect).toBe("manual");
		h.sender.offer("s1", MORE, true);
		expect(h.seen.length).toBe(1);
		h.advance(30_001);
		h.sender.offer("s1", MORE, true);
		await h.sender.idle();
		expect(h.seen.length).toBe(2);
	});
	test("a 429 waits Retry-After, not the doubling backoff", async () => {
		const h = make(() => new Response("{}", { status: 429, headers: { "Retry-After": "120" } }));
		h.sender.offer("s1", ENTRIES, true);
		await h.sender.idle();
		h.advance(119_000);
		h.sender.offer("s1", ENTRIES, true);
		expect(h.seen.length).toBe(1);
		h.advance(2_000);
		h.sender.offer("s1", ENTRIES, true);
		await h.sender.idle();
		expect(h.seen.length).toBe(2);
	});
	test("the eighth consecutive retry waits the one hour ceiling", async () => {
		const h = make(() => Response.json({ ok: true, recorded: 0, retry: true }));
		let waits: number[] = [];
		for (let i = 0; i < 8; i++) {
			h.sender.offer("s1", ENTRIES, true);
			await h.sender.idle();
			let w = 0;
			while (true) {
				const before = h.seen.length;
				h.advance(30_000);
				w += 30_000;
				h.sender.offer("s1", ENTRIES, true);
				await h.sender.idle();
				if (h.seen.length > before) break;
				if (w > USAGE_POST_BACKOFF_MAX_MS + 60_000) break;
			}
			waits = [...waits, w];
		}
		// 30 s doubling: 60, 120, 240, 480, 960, 1920, then the 3600 s ceiling
		expect(waits.at(-1)).toBeGreaterThanOrEqual(USAGE_POST_BACKOFF_MAX_MS - 30_000);
		expect(waits.at(-1)).toBeLessThanOrEqual(USAGE_POST_BACKOFF_MAX_MS + 30_000);
	});
});

describe("bounds", () => {
	test("at most three posts are in flight, and a session already in flight is not offered twice", async () => {
		let release: () => void = () => {};
		const block = new Promise<void>((r) => {
			release = r;
		});
		const h = make(async () => {
			await block;
			return Response.json({ ok: true, recorded: 1, retry: false });
		});
		for (let i = 0; i < 6; i++) h.sender.offer(`s${i}`, ENTRIES, true);
		h.sender.offer("s0", MORE, true);
		expect(h.seen.length).toBe(USAGE_POSTS_IN_FLIGHT_MAX);
		release();
		await h.sender.idle();
	});
	test("fifty posts start per pass; the 51st waits for the next pass", async () => {
		const h = make(() => Response.json({ ok: true, recorded: 1, retry: false }));
		h.sender.beginPass();
		for (let i = 0; i < 60; i++) {
			h.sender.offer(`p${i}`, ENTRIES, true);
			await h.sender.idle();
		}
		expect(h.seen.length).toBe(USAGE_POSTS_PER_PASS_MAX);
		h.sender.beginPass();
		h.sender.offer("p50", ENTRIES, true);
		await h.sender.idle();
		expect(h.seen.length).toBe(USAGE_POSTS_PER_PASS_MAX + 1);
	});
	test("the session memory is bounded", async () => {
		const h = make(() => Response.json({ ok: true, recorded: 1, retry: false }));
		for (let i = 0; i < USAGE_SENDER_SESSIONS_MAX + 50; i++) {
			h.sender.beginPass();
			h.sender.offer(`m${i}`, ENTRIES, true);
			await h.sender.idle();
		}
		expect(h.sender.size()).toBeLessThanOrEqual(USAGE_SENDER_SESSIONS_MAX);
	});
});
