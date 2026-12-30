/**
 * AGEN-183: the two file-change routes. Who may read them is exactly who may read the timeline; the query
 * grammar; the byte limit of a detail answer; and `busy` when the SQLite queue is full.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import "../db/__test_db.js";
import type { FileChangeDetail } from "../../shared/file-changes.js";
import { describeSqliteOnly } from "../test-utils/backend.js";
import { resetIdentityState } from "../test-utils/identity-reset.js";
import {
	bearerHeaders,
	clearInstanceSettings,
	cookieHeadersFor,
	seedKey,
	seedLocalUser,
	setStoredMode,
} from "../test-utils/team-fixtures.js";

const { config } = await import("../config.js");
const { initializeDatabase } = await import("../db/client.js");
const { sessionsRouter } = await import("./sessions.js");
const { OWN_TURN_MAX_WAITING, runInOwnTurn } = await import("../util/own-turn.js");
const F = await import("../test-utils/file-changes-fixtures.js");

const app = new Hono().route("/api/v1", sessionsRouter);
const originalDisableAuth = config.disableAuth;

beforeAll(async () => {
	await initializeDatabase();
});
afterAll(async () => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	await F.removeSeeded();
	await resetIdentityState();
	await clearInstanceSettings();
});

const status = async (path: string, headers?: Headers) =>
	(await app.request(`/api/v1${path}`, { headers })).status;

async function body(path: string, headers?: Headers) {
	const res = await app.request(`/api/v1${path}`, { headers });
	return { status: res.status, json: await res.json() };
}

test("the reads answer every caller as the timeline does", async () => {
	(config as Record<string, unknown>).disableAuth = false;
	await setStoredMode("team");
	const owner = await seedLocalUser("fc-owner");
	const member = await seedLocalUser("fc-member");
	const admin = await seedLocalUser("fc-admin", "admin");
	const sessionId = await F.newSession();
	const [id] = await F.seed(sessionId, [F.editRow()]);

	const callers: [string, Headers | undefined][] = [
		["nobody", undefined],
		["owner", await cookieHeadersFor(owner.id)],
		["member", await cookieHeadersFor(member.id)],
		["admin", await cookieHeadersFor(admin.id)],
	];
	for (const scope of ["manage", "observe", "respond", "ingest"]) {
		const { key } = await seedKey(`fc-${scope}`, [scope], owner.id);
		callers.push([scope, bearerHeaders(key)]);
	}
	const seen: Record<string, number> = {};
	for (const [name, headers] of callers) {
		const timeline = await status(`/sessions/${sessionId}/timeline`, headers);
		seen[name] = timeline;
		expect(await status(`/sessions/${sessionId}/file-changes`, headers), name).toBe(timeline);
		expect(
			await status(`/sessions/${sessionId}/file-changes/detail?ids=${id}`, headers),
			name,
		).toBe(timeline);
	}
	// The control: the callers really do differ.
	expect(seen).toMatchObject({ nobody: 401, ingest: 403, observe: 200, respond: 200, member: 200 });
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
});

describe("the query", () => {
	beforeAll(() => {
		(config as Record<string, unknown>).disableAuth = true;
	});

	test("ids: 1 to 20 distinct event ids", async () => {
		const sessionId = await F.newSession();
		const base = `/sessions/${sessionId}/file-changes/detail`;
		const list = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join(",");
		expect(await status(`${base}?ids=${list(20)}`)).toBe(200);
		expect(await status(`${base}?ids=2147483647`)).toBe(200);
		for (const bad of [list(21), "2147483648", "0", "-1", "1.5", "a", "1,", "1,1", ""]) {
			expect(await body(`${base}?ids=${bad}`), bad).toEqual({
				status: 400,
				json: { error: "invalid_ids", max: 20 },
			});
		}
		expect(await status(base)).toBe(400);
	});

	test("beforeId: a positive event id, clamped to the column's range as the timeline's is", async () => {
		const sessionId = await F.newSession();
		const base = `/sessions/${sessionId}/file-changes`;
		for (const ok of ["2147483647", "2147483648"]) {
			expect(await status(`${base}?beforeId=${ok}`), ok).toBe(200);
		}
		for (const bad of ["0", "-1", "x", ""]) {
			expect(await body(`${base}?beforeId=${bad}`), bad).toMatchObject({
				status: 400,
				json: { error: "invalid_before_id" },
			});
		}
	});

	test("an unknown session is 404", async () => {
		for (const path of ["file-changes", "file-changes/detail?ids=1"]) {
			expect(await body(`/sessions/fc-nope/${path}`)).toEqual({
				status: 404,
				json: { error: "Session not found" },
			});
		}
	});

	test("another session's id is notFound", async () => {
		const mine = await F.newSession();
		const theirs = await F.newSession();
		const [id] = await F.seed(theirs, [F.editRow()]);
		const res = await body(`/sessions/${mine}/file-changes/detail?ids=${id}`);
		expect(res.json).toEqual({ v: 1, edits: [], notReturned: [], notFound: [id] });
	});

	test("inputs of exactly 1 MiB come back whole; one byte more leaves the last out", async () => {
		const MIB = 1024 * 1024;
		const write = (bytes: number) =>
			F.toolRow(
				"Write",
				F.inputOfBytes(bytes, (n) => "x".repeat(n)),
			);
		const quarter = MIB / 4;
		for (const [last, returned] of [
			[100, 5],
			[101, 4],
		] as const) {
			const sessionId = await F.newSession();
			const ids = await F.seed(
				sessionId,
				[quarter, quarter, quarter, quarter - 100, last].map(write),
			);
			const res = await body(`/sessions/${sessionId}/file-changes/detail?ids=${ids.join(",")}`);
			const detail = res.json as FileChangeDetail;
			expect(detail.edits.map((e) => e.eventId)).toEqual(ids.slice(0, returned));
			expect(detail.notReturned).toEqual(ids.slice(returned));
			expect(detail.notFound).toEqual([]);
		}
	});

	describeSqliteOnly("on SQLite", () => {
		test("a full queue answers 503 with Retry-After", async () => {
			const sessionId = await F.newSession();
			let release = () => {};
			const held = runInOwnTurn(
				() =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			);
			// Let the held job leave the queue before filling it.
			await Bun.sleep(5);
			const waiting = Array.from({ length: OWN_TURN_MAX_WAITING }, () =>
				runInOwnTurn(async () => {}),
			);
			try {
				for (const path of ["file-changes", "file-changes/detail?ids=1"]) {
					const res = await app.request(`/api/v1/sessions/${sessionId}/${path}`);
					expect(res.status).toBe(503);
					expect(res.headers.get("Retry-After")).toBe("1");
					expect(await res.json()).toEqual({ error: "busy" });
				}
			} finally {
				release();
				await Promise.all([held, ...waiting]);
			}
		});
	});
});
