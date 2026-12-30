import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import "./ai/__test_db.js";

const { getDb, initializeDatabase } = await import("../db/client.js");
const { events, managedSessions, sessions } = await import("../db/schema/index.js");
const { appendManagedSessionDelivery, appendManagedSessionEvents, upsertManagedSessionState } =
	await import("./managed-session-state.js");
const { seedOwnedLaunch } = await import("../test-utils/owned-launch.js");
const { manualScheduler, quiesce } = await import("../test-utils/manual-scheduler.js");
const { configurePushRuntime, _resetDispatchForTest } = await import("./push/dispatch.js");
const { startTurnSettle, stopTurnSettle, _candidateCountForTest } = await import(
	"./push/turn-settle.js"
);

beforeAll(() => initializeDatabase());

beforeEach(async () => {
	await getDb().delete(events).execute();
	await getDb().delete(managedSessions).execute();
	await getDb().delete(sessions).execute();
});

async function mkSession(sessionId: string, metadata: Record<string, unknown> = {}) {
	await getDb()
		.insert(sessions)
		.values({
			sessionId,
			displayName: sessionId,
			agentType: "codex_cli",
			status: "active",
			lastActivityAt: new Date().toISOString(),
			metadata,
		})
		.execute();
}

async function readSession(sessionId: string) {
	const [row] = await getDb().select().from(sessions).where(eq(sessions.sessionId, sessionId));
	return row;
}

describe("upsertManagedSessionState — metadata merge (late read-modify-write)", () => {
	test("merges input.metadata onto existing metadata for an existing session", async () => {
		await mkSession("managed-1", { existing: "value" });
		await seedOwnedLaunch("managed-1", "sup-1");

		await upsertManagedSessionState("sup-1", {
			sessionId: "managed-1",
			metadata: { providerRunId: "run-1" },
		});

		const row = await readSession("managed-1");
		expect(row?.metadata).toEqual({ existing: "value", providerRunId: "run-1" });
	});

	test("preserves a concurrent writer's metadata keys (e.g. permissionWait) alongside its own", async () => {
		await mkSession("managed-2", {
			permissionWait: { ids: ["a"], anon: 0, prevStatus: "implementing" },
		});
		await seedOwnedLaunch("managed-2", "sup-1");

		await upsertManagedSessionState("sup-1", {
			sessionId: "managed-2",
			metadata: { providerRunId: "run-2" },
		});

		const row = await readSession("managed-2");
		expect(row?.metadata).toEqual({
			permissionWait: { ids: ["a"], anon: 0, prevStatus: "implementing" },
			providerRunId: "run-2",
		});
	});

	test("new-session insert path is unaffected — metadata is just input.metadata", async () => {
		await seedOwnedLaunch("managed-new", "sup-1");
		await upsertManagedSessionState("sup-1", {
			sessionId: "managed-new",
			metadata: { providerRunId: "run-new" },
		});

		const row = await readSession("managed-new");
		expect(row?.metadata).toEqual({ providerRunId: "run-new" });
	});
});

// F85 (ian mid-build): the returned `session` (what supervisors.ts's
// `c.json(result)` sends back to the caller verbatim) must carry
// nameSource/nativeName, not just the WS broadcast the caller can't see.
describe("upsertManagedSessionState — result.session carries nameSource/nativeName (F85)", () => {
	test("a manually-pinned session's result.session reflects nameSource:'user'", async () => {
		await mkSession("managed-pinned", { renameSource: "user", nativeName: "codex-thread-name" });
		await seedOwnedLaunch("managed-pinned", "sup-1");

		const result = await upsertManagedSessionState("sup-1", {
			sessionId: "managed-pinned",
			metadata: { providerRunId: "run-3" },
		});

		expect(result.session.nameSource).toBe("user");
		expect(result.session.nativeName).toBe("codex-thread-name");
	});

	test("a new session's result.session defaults to nameSource:'generated'", async () => {
		await seedOwnedLaunch("managed-generated", "sup-1");

		const result = await upsertManagedSessionState("sup-1", {
			sessionId: "managed-generated",
		});

		expect(result.session.nameSource).toBe("generated");
		expect(result.session.nativeName).toBeNull();
	});
});

// AGEN-122 (F14, F51): what a fork's rows store is rebuilt from a whitelist on the way in.
describe("appendManagedSessionEvents: a fork's row payloads are whitelisted", () => {
	const storedPayloads = async (sessionId: string) =>
		(
			await getDb().select().from(events).where(eq(events.sessionId, sessionId)).orderBy(events.id)
		).map((e) => e.rawPayload as Record<string, unknown>);

	test("a call row stores its five keys; an exit code out of range is dropped while the row stores", async () => {
		await mkSession("fork-1");
		await seedOwnedLaunch("fork-1", "sup-1");
		await appendManagedSessionEvents("sup-1", "fork-1", [
			{
				eventType: "HeadlessStatus",
				category: "progress_update",
				content: "Bash: didn't succeed",
				rawPayload: {
					source: "claude_stream",
					kind: "call",
					claudeStreamRuntime: true,
					tool: "Bash",
					toolOutcome: "failed",
					is_error: true,
					exit_code: 300,
					tool_use_id: "toolu_01abc",
					command: "cat ~/.ssh/id_rsa",
				},
			},
			{
				eventType: "HeadlessStatus",
				category: "progress_update",
				content: "Bash: didn't succeed (second)",
				rawPayload: {
					source: "claude_stream",
					kind: "call",
					claudeStreamRuntime: true,
					tool: "Bash",
					toolOutcome: "failed",
					is_error: true,
					exit_code: 3,
					tool_use_id: "toolu_02abc",
				},
			},
		]);
		const [dropped, kept] = await storedPayloads("fork-1");
		expect(dropped).toEqual({
			source: "claude_stream",
			kind: "call",
			claudeStreamRuntime: true,
			tool: "Bash",
			toolOutcome: "failed",
			is_error: true,
			tool_use_id: "toolu_01abc",
		});
		expect(kept?.exit_code).toBe(3);
	});

	test("an unasked-turn row with an extra key is stored without it; a row without the marker is untouched", async () => {
		await mkSession("fork-2");
		await seedOwnedLaunch("fork-2", "sup-1");
		await appendManagedSessionEvents("sup-1", "fork-2", [
			{
				eventType: "HeadlessStatus",
				category: "progress_update",
				content: "x",
				rawPayload: {
					source: "claude_stream",
					kind: "turn_unasked",
					claudeStreamRuntime: true,
					command: "rm -rf /",
				},
			},
			{
				eventType: "ManagedWarning",
				category: "system_event",
				content: "y",
				rawPayload: { anything: "stays" },
			},
		]);
		const [row, other] = await storedPayloads("fork-2");
		expect(row).toEqual({
			source: "claude_stream",
			kind: "turn_unasked",
			claudeStreamRuntime: true,
		});
		expect(other).toEqual({ anything: "stays" });
	});

	// The canary's `detail-in-row` mutation (AGEN-123) puts a `leaked` key on a turn_unasked row. The whitelist
	// strips it, so that variant survives by design; the canary now leaks through `content`, which the whitelist keeps.
	test("a leaked key on a turn_unasked row never reaches storage, through the real append path", async () => {
		await mkSession("fork-3");
		await seedOwnedLaunch("fork-3", "sup-1");
		const token = "FT-LEAK-7f3a9c";
		await appendManagedSessionEvents("sup-1", "fork-3", [
			{
				eventType: "HeadlessStatus",
				category: "progress_update",
				content: "Read (1): ran without asking",
				rawPayload: {
					source: "claude_stream",
					kind: "turn_unasked",
					claudeStreamRuntime: true,
					leaked: token,
				},
			},
		]);
		const rows = await getDb().select().from(events).where(eq(events.sessionId, "fork-3"));
		expect(JSON.stringify(rows)).not.toContain(token);
	});

	// Review M1: the whitelist follows the session, not the sender's marker, and a call row's text is the fixed words.
	describe("a session the server marked as a fork is normalized whatever the sender says", () => {
		const SECRET = "TOKEN-sk-live-4f2a";
		const mkFork = async (id: string) => {
			await mkSession(id, { forkedFromSessionId: "source-1" });
			await seedOwnedLaunch(id, "sup-1", { takeover: true });
		};
		const rowsOf = (id: string) =>
			getDb().select().from(events).where(eq(events.sessionId, id)).orderBy(events.id);

		test("an unmarked row keeps no payload key outside the whitelist, and no marker is invented", async () => {
			await mkFork("fork-m1-a");
			await appendManagedSessionEvents("sup-1", "fork-m1-a", [
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content: "Bash: didn't succeed",
					rawPayload: {
						source: "claude_stream",
						kind: "call",
						tool: "Bash",
						toolOutcome: "failed",
						tool_use_id: "toolu_m1",
						command: SECRET,
						output: SECRET,
					},
				},
			]);
			const [row] = await rowsOf("fork-m1-a");
			expect(JSON.stringify(row)).not.toContain(SECRET);
			expect(row?.rawPayload).toEqual({
				source: "claude_stream",
				kind: "call",
				tool: "Bash",
				toolOutcome: "failed",
				tool_use_id: "toolu_m1",
			});
		});

		test("host text in a call row's content is replaced by the fixed words; the legitimate rows are kept as sent", async () => {
			await mkFork("fork-m1-b");
			const call = (content: string, id: string, extra: object = {}) => ({
				eventType: "HeadlessStatus",
				category: "progress_update" as const,
				content,
				rawPayload: {
					source: "claude_stream",
					kind: "call",
					claudeStreamRuntime: true,
					tool: "Bash",
					toolOutcome: "approved",
					tool_use_id: id,
					...extra,
				},
			});
			await appendManagedSessionEvents("sup-1", "fork-m1-b", [
				call(`Bash: ${SECRET}`, "toolu_1"),
				call("Read: ran, you approved it", "toolu_2", { tool: "Read" }),
				call("Subagent Read: ran without asking", "toolu_3", { toolOutcome: "unasked" }),
				call("Agent: ran, you approved it", "toolu_4", { tool: "Agent" }),
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content: `Ran without asking you this turn: Read (4), Bash (2). ${SECRET}`,
					rawPayload: { source: "claude_stream", kind: "turn_unasked", claudeStreamRuntime: true },
				},
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content:
						"Ran without asking you this turn: Read (4), Bash (2). These were read-only, or your Claude settings allowed them.",
					rawPayload: { source: "claude_stream", kind: "turn_unasked", claudeStreamRuntime: true },
				},
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content: "Claude tried this and was refused: Write (1).",
					rawPayload: { source: "claude_stream", kind: "turn_refused", claudeStreamRuntime: true },
				},
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content: SECRET,
					rawPayload: { source: "claude_stream", kind: "mystery", claudeStreamRuntime: true },
				},
				{
					eventType: "HeadlessPromptSubmitted",
					category: "prompt",
					content: "please run the tests",
					rawPayload: { source: "agentpulse_workspace", claudeStreamRuntime: true },
				},
				{
					eventType: "HeadlessPromptFailed",
					category: "system_event",
					content: "The turn didn't finish.",
					rawPayload: { status: "turn_error", claudeStreamRuntime: true },
				},
			]);
			const rows = await rowsOf("fork-m1-b");
			expect(JSON.stringify(rows)).not.toContain(SECRET);
			expect(rows.map((r) => r.content)).toEqual([
				"Bash: ran, you approved it",
				"Read: ran, you approved it",
				"Subagent Read: ran without asking",
				"Agent: ran, you approved it",
				"Ran without asking you this turn:",
				"Ran without asking you this turn: Read (4), Bash (2). These were read-only, or your Claude settings allowed them.",
				"Claude tried this and was refused: Write (1).",
				null,
				"please run the tests",
				"The turn didn't finish.",
			]);
		});

		test("a session that is not a fork keeps its content (positive control)", async () => {
			await mkSession("plain-m1");
			await seedOwnedLaunch("plain-m1", "sup-1");
			await appendManagedSessionEvents("sup-1", "plain-m1", [
				{
					eventType: "HeadlessStatus",
					category: "progress_update",
					content: "anything the launch says",
					rawPayload: { kind: "call", extra: "kept" },
				},
			]);
			const [row] = await rowsOf("plain-m1");
			expect(row?.content).toBe("anything the launch says");
			expect(row?.rawPayload).toEqual({ kind: "call", extra: "kept" });
		});
	});

	test("an Agent call row keeps its tool name; a non-reported name loses it", async () => {
		await mkSession("fork-4");
		await seedOwnedLaunch("fork-4", "sup-1");
		const call = (tool: string, id: string) => ({
			eventType: "HeadlessStatus",
			category: "progress_update" as const,
			content: `${tool}: ran, you approved it`,
			rawPayload: {
				source: "claude_stream",
				kind: "call",
				claudeStreamRuntime: true,
				tool,
				toolOutcome: "approved",
				is_error: false,
				tool_use_id: id,
			},
		});
		await appendManagedSessionEvents("sup-1", "fork-4", [
			call("Agent", "toolu_agent1"),
			call("Task", "toolu_task1"),
		]);
		const [agent, task] = await storedPayloads("fork-4");
		expect(agent?.tool).toBe("Agent");
		expect(task).not.toHaveProperty("tool");
	});
});

describe("upsertManagedSessionState: forkOptionsConsentUserId is server-owned", () => {
	test("a state report can neither set nor overwrite it", async () => {
		await mkSession("fork-consent-set");
		await seedOwnedLaunch("fork-consent-set", "sup-1");
		await upsertManagedSessionState("sup-1", {
			sessionId: "fork-consent-set",
			metadata: { forkOptionsConsentUserId: "attacker", providerRunId: "r" },
		});
		const set = await readSession("fork-consent-set");
		expect(set?.metadata).toEqual({ providerRunId: "r" });

		await mkSession("fork-consent-kept", { forkOptionsConsentUserId: "alice" });
		await seedOwnedLaunch("fork-consent-kept", "sup-1");
		await upsertManagedSessionState("sup-1", {
			sessionId: "fork-consent-kept",
			metadata: { forkOptionsConsentUserId: "attacker", providerRunId: "r" },
		});
		const kept = await readSession("fork-consent-kept");
		expect(kept?.metadata).toEqual({ forkOptionsConsentUserId: "alice", providerRunId: "r" });
	});
});

// AGEN-146: managed reports are redacted on both append paths, and a title or model name carrying a key is
// masked before it names a session.
describe("managed reports are redacted (AGEN-146)", () => {
	const KEY = `sk-ant-${"api03-"}${"A".repeat(40)}`;
	const PROOF = "AAAAAAAAAAAAAAAA";
	const message = (content: string) => ({
		eventType: "ManagedAgentMessage",
		category: "assistant_message" as const,
		content,
	});

	test("an agent message carrying a key, with no delivery id", async () => {
		await mkSession("red-1");
		await seedOwnedLaunch("red-1", "sup-1");
		await appendManagedSessionEvents("sup-1", "red-1", [message(`token ${KEY}`)]);
		const rows = await getDb().select().from(events).where(eq(events.sessionId, "red-1"));
		expect(JSON.stringify(rows)).not.toContain(PROOF);
		expect(rows[0]?.content).toContain("[REDACTED:anthropic_api_key]");
	});

	test("an agent message carrying a key, with a delivery id (the receipt transaction)", async () => {
		await mkSession("red-2");
		await seedOwnedLaunch("red-2", "sup-1");
		const result = await appendManagedSessionDelivery("sup-1", "red-2", [message(`token ${KEY}`)], {
			deliveryId: "dlv-red-2",
			bodyDigest: "d",
		});
		expect(result.replay).toBe(false);
		const rows = await getDb().select().from(events).where(eq(events.sessionId, "red-2"));
		expect(JSON.stringify(rows)).not.toContain(PROOF);
	});

	test("thread titles and the model name carrying a key are masked on a new and on an existing session", async () => {
		await seedOwnedLaunch("red-3", "sup-1");
		await upsertManagedSessionState("sup-1", {
			sessionId: "red-3",
			desiredThreadTitle: `title ${KEY}`,
			providerThreadTitle: `title ${KEY}`,
			model: `m ${KEY}`,
		});
		await upsertManagedSessionState("sup-1", {
			sessionId: "red-3",
			desiredThreadTitle: `second ${KEY}`,
			model: `m2 ${KEY}`,
		});
		const [session] = await getDb().select().from(sessions).where(eq(sessions.sessionId, "red-3"));
		const [managed] = await getDb()
			.select()
			.from(managedSessions)
			.where(eq(managedSessions.sessionId, "red-3"));
		expect(JSON.stringify([session, managed])).not.toContain(PROOF);
		expect(session?.displayName).toContain("[REDACTED:anthropic_api_key]");
		expect(session?.model).toContain("[REDACTED:anthropic_api_key]");
	});
});

describe("settle: managed turns arm and cancel the Your turn candidate", () => {
	const MARK = { source: "agentpulse_workspace", codexRuntime: true };
	const submitted = {
		eventType: "HeadlessPromptSubmitted",
		category: "prompt" as const,
		content: "run the tests",
		rawPayload: MARK,
	};
	const completed = {
		eventType: "HeadlessPromptCompleted",
		category: "system_event" as const,
		content: "Codex finished the turn.",
		rawPayload: { codexTurnId: "turn-1", status: "completed", codexRuntime: true },
	};
	let seen: { type: string; sessionId?: string; turnKey?: string }[] = [];
	let clock: ReturnType<typeof manualScheduler>;
	const count = (type: string, sessionId?: string) =>
		seen.filter((e) => e.type === type && (sessionId === undefined || e.sessionId === sessionId))
			.length;
	const ticks = quiesce;
	const quiet = { info: () => undefined, warn: () => undefined };

	async function managed(sessionId: string) {
		await mkSession(sessionId);
		await seedOwnedLaunch(sessionId, "sup-1", { agentType: "codex_cli" });
	}

	beforeEach(() => {
		seen = [];
		_resetDispatchForTest();
		clock = manualScheduler();
		startTurnSettle({ scheduler: clock.scheduler, isIngestBusy: () => false });
		configurePushRuntime({
			targets: {
				resolve: async (event) => {
					seen.push(event as (typeof seen)[number]);
					return [
						{
							id: "phone",
							userId: "u",
							ownerlessKeyId: null,
							platform: "ios",
							relayDeviceId: "relay-phone",
							sendTokenCiphertext: "t",
							kid: "k",
							publicKey: "AAAA",
							clientServerRef: "r",
							prefs: {},
						},
					];
				},
			},
			service: {
				sendToDevices: async () => [{ deviceId: "phone", status: "sent", pushId: null }],
			},
			logger: quiet,
		});
	});
	afterEach(() => {
		stopTurnSettle();
		configurePushRuntime(null);
		setSystemTime();
	});

	test("settle: a turn report whose guarded write matched no row arms nothing and announces nothing", async () => {
		await mkSession("mt-other");
		await seedOwnedLaunch("mt-other", "sup-1", { agentType: "claude_code" });
		await appendManagedSessionEvents("sup-1", "mt-other", [completed]);
		await ticks();
		expect(count("turn_ended", "mt-other")).toBe(0);
		await clock.advance(31_000);
		await ticks();
		expect(count("turn_completed", "mt-other")).toBe(0);
		// Positive control: the same report on a Codex launch is announced.
		await managed("mt-codex");
		await appendManagedSessionEvents("sup-1", "mt-codex", [completed]);
		await ticks();
		expect(count("turn_ended", "mt-codex")).toBe(1);
	});

	test("settle: a managed turn end arms and a managed turn start cancels", async () => {
		await managed("mt-end");
		await managed("mt-start");
		await managed("mt-delivery");
		await appendManagedSessionEvents("sup-1", "mt-end", [completed]);
		await appendManagedSessionEvents("sup-1", "mt-start", [completed]);
		await appendManagedSessionEvents("sup-1", "mt-start", [submitted]);
		await appendManagedSessionDelivery("sup-1", "mt-delivery", [completed], {
			deliveryId: "d1",
			bodyDigest: "b1",
		});
		await ticks();
		expect([count("turn_ended", "mt-end"), count("turn_ended", "mt-start")]).toEqual([1, 1]);
		expect(count("turn_ended", "mt-delivery")).toBe(1);

		await clock.advance(30_001);
		await ticks();
		expect(count("turn_completed", "mt-end")).toBe(1);
		expect(count("turn_completed", "mt-delivery")).toBe(1);
		expect(count("turn_completed", "mt-start")).toBe(0);
	});

	test("settle: post-commit only", async () => {
		// 1. an afterRows seam that throws: no turn_ended, and the candidate armed before is left as it was
		await managed("pc-rollback");
		await appendManagedSessionEvents("sup-1", "pc-rollback", [completed]);
		const armed = _candidateCountForTest();
		await expect(
			appendManagedSessionDelivery(
				"sup-1",
				"pc-rollback",
				[submitted],
				{ deliveryId: "d-rollback", bodyDigest: "b" },
				{
					afterRows: async () => {
						throw new Error("seam");
					},
				},
			),
		).rejects.toThrow("seam");
		await ticks();
		expect(count("turn_ended", "pc-rollback")).toBe(1);
		expect(_candidateCountForTest()).toBe(armed); // the start was rolled back, so it cancelled nothing
		await clock.advance(30_001);
		await ticks();
		expect(count("turn_completed", "pc-rollback")).toBe(1);

		// 2. a receipt replay does nothing
		await managed("pc-replay");
		const delivery = { deliveryId: "d-replay", bodyDigest: "b2" };
		await appendManagedSessionDelivery("sup-1", "pc-replay", [completed], delivery);
		const again = await appendManagedSessionDelivery("sup-1", "pc-replay", [completed], delivery);
		expect(again.replay).toBe(true);
		await ticks();
		expect(count("turn_ended", "pc-replay")).toBe(1);

		// 3. a late report (an outbox replay) does nothing
		await managed("pc-late");
		await appendManagedSessionEvents("sup-1", "pc-late", [completed], { late: true });
		await appendManagedSessionDelivery(
			"sup-1",
			"pc-late",
			[completed],
			{ deliveryId: "d-late", bodyDigest: "b3" },
			undefined,
			{ late: true },
		);
		await ticks();
		expect(count("turn_ended", "pc-late")).toBe(0);
		await clock.advance(30_001);
		await ticks();
		expect(count("turn_completed", "pc-late")).toBe(0);
	});

	test("settle: at settleMs 0 nothing fires before the delivery resolves", async () => {
		startTurnSettle({ settleMs: 0, pendingSettleMs: 0 }); // the real scheduler: the next tick
		await managed("pc-zero");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const delivery = appendManagedSessionDelivery(
			"sup-1",
			"pc-zero",
			[completed],
			{ deliveryId: "d-zero", bodyDigest: "b4" },
			{ afterRows: () => gate },
		);
		for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
		expect(seen).toEqual([]); // the rows are written but not committed: no push, no candidate
		release();
		await delivery;
		for (let i = 0; i < 100 && count("turn_completed", "pc-zero") === 0; i++) {
			await new Promise((r) => setTimeout(r, 0));
		}
		expect(count("turn_ended", "pc-zero")).toBe(1);
		expect(count("turn_completed", "pc-zero")).toBe(1);
	});

	test("two managed turn ends in one millisecond get distinct identities and two pushes each", async () => {
		await managed("mt-tick");
		setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
		await appendManagedSessionEvents("sup-1", "mt-tick", [completed]);
		await appendManagedSessionEvents("sup-1", "mt-tick", [completed]);
		setSystemTime();
		await ticks();
		const keys = seen.filter((e) => e.type === "turn_ended").map((e) => e.turnKey);
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
		for (const key of keys) expect(key).toMatch(/^m\d+-\d+$/);
	});
});
