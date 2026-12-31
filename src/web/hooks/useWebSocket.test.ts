import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import { act } from "react";
import {
	INBOX_READ_MIN_GAP_MS,
	INBOX_RETRY_MS,
	_setInboxReadGapForTest,
	_setInboxRetryForTest,
} from "../lib/hidden-tab-alerts.js";
import { useConnectionStore } from "../stores/connection-store.js";
import { useDashboardScopeStore } from "../stores/dashboard-scope-store.js";
import { useEventStore } from "../stores/event-store.js";
import { useInboxSignalStore } from "../stores/inbox-signal-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { _resetIdentityRecheckForTest, useUserStore } from "../stores/user-store.js";
import {
	fireVisibilityChange,
	installDomStubs,
	removeDomStubs,
	renderHook,
	setDocumentHidden,
} from "../test-utils/render-hook.js";
import { useWebSocket } from "./useWebSocket.js";

const ME = "me-id";
const ALICE = "alice-id";

class FakeSocket {
	static all: FakeSocket[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	sent: string[] = [];
	constructor(public url: string) {
		FakeSocket.all.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close() {}
}

const notifications: Array<{ title: string; body: string | undefined }> = [];
class FakeNotification {
	static permission = "granted";
	constructor(title: string, options?: { body?: string }) {
		notifications.push({ title, body: options?.body });
	}
}

// biome-ignore lint/suspicious/noExplicitAny: hand-built rows stand in for the server's DTO
function row(id: string, owner: string | null, isWorking: boolean): any {
	return {
		sessionId: id,
		displayName: id,
		ownerUserId: owner,
		ownerKind: owner ? "user" : "unassigned",
		status: "active",
		isWorking,
		isArchived: false,
		endedAt: null,
		isPinned: false,
		cwd: "/w/proj",
		agentType: "claude_code",
	};
}

async function deliver(socket: FakeSocket, message: unknown) {
	await act(async () => {
		socket.onmessage?.({ data: JSON.stringify(message) });
		// The alert engine is its own chunk: let a frame's alert (and the first load of the chunk) land.
		await new Promise((r) => setTimeout(r, 0));
	});
}

async function finishedAfterWorking(socket: FakeSocket, session: (working: boolean) => unknown) {
	await deliver(socket, { type: "session_updated", data: { session: session(true) } });
	await deliver(socket, { type: "session_updated", data: { session: session(false) } });
}

const storage = new Map<string, string>();
const setNewSession = (on: boolean) =>
	storage.set("agentpulse-notify-new-session", on ? "true" : "false");
const setEveryTurn = (on: boolean) =>
	storage.set("agentpulse-notify-every-turn", on ? "true" : "false");

const realGlobals: Record<string, unknown> = {};
let hook: ReturnType<typeof renderHook<boolean, unknown>>;
let socket: FakeSocket;

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());

beforeEach(async () => {
	const g = globalThis as unknown as Record<string, unknown>;
	for (const key of ["WebSocket", "Notification", "location", "localStorage"])
		realGlobals[key] = g[key];
	storage.clear();
	g.localStorage = {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
	};
	g.WebSocket = FakeSocket;
	g.Notification = FakeNotification;
	g.location = { protocol: "http:", host: "app.test" };
	FakeSocket.all = [];
	notifications.length = 0;
	setDocumentHidden(true);
	useSessionStore.setState({ sessions: [] });
	useEventStore.setState({ liveEvents: new Map() });
	useUserStore.setState({ userId: ME, mode: "team", effectiveRole: "member" } as never);
	useDashboardScopeStore.setState({ owner: "all", resolved: true });
	hook = renderHook((enabled: boolean) => useWebSocket(enabled), true);
	await hook.render(true);
	socket = FakeSocket.all[0];
});

afterEach(async () => {
	await hook.unmount();
	const g = globalThis as unknown as Record<string, unknown>;
	for (const [key, value] of Object.entries(realGlobals)) {
		if (value === undefined) delete g[key];
		else g[key] = value;
	}
	useDashboardScopeStore.setState({ owner: "all", host: "", resolved: true });
	useUserStore.setState({ mode: "solo" } as never);
});

describe("desktop notification when a session stops working in a hidden tab (it says stopped, never finished)", () => {
	beforeEach(() => setEveryTurn(true));

	test("the viewer's own session notifies under Everyone", async () => {
		await finishedAfterWorking(socket, (w) => row("s-mine", ME, w));
		expect(notifications.map((n) => n.title)).toEqual(["s-mine stopped"]);
	});

	test("and while the view is another person's sessions: the notification doesn't depend on the view", async () => {
		useDashboardScopeStore.setState({ owner: ALICE, resolved: true });
		await finishedAfterWorking(socket, (w) => row("s-mine", ME, w));
		expect(notifications.map((n) => n.title)).toEqual(["s-mine stopped"]);
		expect(useSessionStore.getState().sessions).toEqual([]);
	});

	test("another person's session never notifies, in any view", async () => {
		await finishedAfterWorking(socket, (w) => row("s-hers", ALICE, w));
		useDashboardScopeStore.setState({ owner: ALICE, resolved: true });
		await finishedAfterWorking(socket, (w) => row("s-hers-2", ALICE, w));
		expect(notifications).toEqual([]);
	});

	test("an unowned session doesn't notify in team mode", async () => {
		await finishedAfterWorking(socket, (w) => row("s-none", null, w));
		expect(notifications).toEqual([]);
	});

	test("nothing fires while the tab is visible", async () => {
		setDocumentHidden(false);
		await finishedAfterWorking(socket, (w) => row("s-mine", ME, w));
		expect(notifications).toEqual([]);
	});

	test("solo notifies for every session, as before", async () => {
		useUserStore.setState({ mode: "solo", userId: null } as never);
		await finishedAfterWorking(socket, (w) => row("s-any", ALICE, w));
		expect(notifications.map((n) => n.title)).toEqual(["s-any stopped"]);
	});
});

describe("notifications that must not fire", () => {
	const updated = (session: unknown) => ({ type: "session_updated", data: { session } });

	test("an update that was not a working-to-finished transition doesn't notify", async () => {
		await deliver(socket, updated(row("s-mine", ME, false)));
		await deliver(socket, updated(row("s-mine", ME, false)));
		await deliver(socket, updated(row("s-mine", ME, true)));
		await deliver(socket, updated(row("s-mine", ME, true)));
		expect(notifications).toEqual([]);
	});

	test("someone else's new session doesn't notify; the viewer's own does, once this browser opts in", async () => {
		setNewSession(true);
		await deliver(socket, {
			type: "session_created",
			data: { session: row("s-hers", ALICE, true) },
		});
		expect(notifications).toEqual([]);
		await deliver(socket, { type: "session_created", data: { session: row("s-mine", ME, true) } });
		expect(notifications.map((n) => n.title)).toEqual(["New session"]);
	});

	test("with no viewer id nothing counts as the viewer's own", async () => {
		useUserStore.setState({ userId: null, mode: "team" } as never);
		await finishedAfterWorking(socket, (w) => row("s-none", null, w));
		await finishedAfterWorking(socket, (w) => row("s-any", ALICE, w));
		await deliver(socket, { type: "session_created", data: { session: row("s-new", null, true) } });
		expect(notifications).toEqual([]);
	});
});

describe("live events (only a session id)", () => {
	const event = (sessionId: string) => ({ type: "new_event", data: { sessionId, id: 1 } });

	test("under a narrowed view another person's events don't pile up in the event store", async () => {
		useDashboardScopeStore.setState({ owner: "me", resolved: true });
		useSessionStore.setState({ sessions: [row("s-mine", ME, false)] });
		await deliver(socket, event("s-hers-1"));
		await deliver(socket, event("s-hers-2"));
		await deliver(socket, event("s-mine"));
		expect([...useEventStore.getState().liveEvents.keys()]).toEqual(["s-mine"]);
	});

	test("a session the store doesn't hold is still followed while its detail page is open", async () => {
		useDashboardScopeStore.setState({ owner: "me", resolved: true });
		// biome-ignore lint/suspicious/noExplicitAny: the detail page's seam on the event store
		(useEventStore as any).setState({ watchedSessionId: "s-hers-open" });
		await deliver(socket, event("s-hers-open"));
		await deliver(socket, event("s-hers-closed"));
		expect([...useEventStore.getState().liveEvents.keys()]).toEqual(["s-hers-open"]);
	});

	test("solo keeps every event", async () => {
		useUserStore.setState({ mode: "solo", userId: null } as never);
		await deliver(socket, event("s-any"));
		expect([...useEventStore.getState().liveEvents.keys()]).toEqual(["s-any"]);
	});
});

describe("a row from a server that sends no owner at all", () => {
	test("is kept if it was already shown and is not added if it wasn't", async () => {
		useDashboardScopeStore.setState({ owner: "me", resolved: true });
		const legacy = (id: string, working: boolean) => {
			const { ownerUserId: _o, ownerKind: _k, ...rest } = row(id, null, working);
			return rest;
		};
		useSessionStore.setState({ sessions: [legacy("s-shown", false) as never] });
		await deliver(socket, { type: "session_updated", data: { session: legacy("s-shown", true) } });
		await deliver(socket, { type: "session_updated", data: { session: legacy("s-new", true) } });
		const rows = useSessionStore.getState().sessions;
		expect(rows.map((s) => s.sessionId)).toEqual(["s-shown"]);
		expect(rows[0].isWorking).toBe(true);
	});
});

describe("a socket that reconnects re-asks who the viewer is", () => {
	const realFetch = globalThis.fetch;
	let meCalls = 0;

	beforeEach(() => {
		meCalls = 0;
		_resetIdentityRecheckForTest();
		useConnectionStore.setState({ lastConnectedAt: null });
		globalThis.fetch = ((url: string) => {
			if (!String(url).includes("/auth/me")) {
				return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
			}
			meCalls += 1;
			return Promise.resolve(
				new Response(
					JSON.stringify({
						authenticated: true,
						user: { name: "me", source: "local", id: ME, role: "user", userId: ME },
						signOutUrl: null,
						disableAuth: false,
						allowSignup: false,
						mode: "team",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);
		}) as unknown as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	test("the first connection asks nothing; the second does, once", async () => {
		await act(async () => {
			socket.onopen?.();
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(meCalls).toBe(0);

		await act(async () => {
			socket.onopen?.();
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(meCalls).toBe(1);
	});
});

describe("a machine filter on the dashboard", () => {
	const onMachine = (id: string, machine: string | null | undefined, working = true) => ({
		...row(id, ME, working),
		...(machine === undefined ? {} : { machine }),
	});
	const shown = () => useSessionStore.getState().sessions.map((s) => s.sessionId);

	test("a session pushed on the chosen machine appears; one on another machine does not", async () => {
		useDashboardScopeStore.setState({ host: "build-01" });
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("on", "build-01") },
		});
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("off", "edge-02") },
		});
		await deliver(socket, { type: "session_updated", data: { session: onMachine("none", null) } });
		expect(shown()).toEqual(["on"]);
	});

	test("a shown session that moves to another machine leaves the list", async () => {
		useDashboardScopeStore.setState({ host: "build-01" });
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("a", "build-01") },
		});
		await deliver(socket, {
			type: "session_updated",
			data: { session: onMachine("a", "edge-02") },
		});
		expect(shown()).toEqual([]);
	});

	test("unknown takes the sessions with no machine", async () => {
		useDashboardScopeStore.setState({ host: "\u001funknown" });
		await deliver(socket, { type: "session_created", data: { session: onMachine("n", null) } });
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("m", "build-01") },
		});
		expect(shown()).toEqual(["n"]);
	});

	test("every machine takes everything, as before", async () => {
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("a", "build-01") },
		});
		await deliver(socket, {
			type: "session_created",
			data: { session: onMachine("b", "edge-02") },
		});
		expect(shown().sort()).toEqual(["a", "b"]);
	});

	test("which machine is on screen doesn't decide who is notified", async () => {
		setEveryTurn(true);
		useDashboardScopeStore.setState({ host: "edge-02" });
		await finishedAfterWorking(socket, (w) => onMachine("s-mine", "build-01", w));
		expect(notifications.map((n) => n.title)).toEqual(["s-mine stopped"]);
		expect(shown()).toEqual([]);
	});
});

describe("a message type this client doesn't know", () => {
	test("is ignored: no session, no event, no notification, and the socket keeps working", async () => {
		await deliver(socket, { type: "subscribe_rejected", reason: "rate_limited" });
		await deliver(socket, { type: "something_new", data: { session: row("s-x", ME, true) } });
		expect(useSessionStore.getState().sessions).toEqual([]);
		expect(notifications).toEqual([]);

		await deliver(socket, { type: "session_updated", data: { session: row("s-mine", ME, true) } });
		expect(useSessionStore.getState().sessions.map((s) => s.sessionId)).toEqual(["s-mine"]);
	});
});

describe("inbox_changed", () => {
	test("tells inbox screens to re-read, and touches nothing else", async () => {
		const before = useInboxSignalStore.getState().version;
		await deliver(socket, { type: "inbox_changed", data: { at: "2026-10-01T00:00:00Z" } });
		expect(useInboxSignalStore.getState().version).toBe(before + 1);
		expect(useSessionStore.getState().sessions).toEqual([]);
		expect(notifications).toEqual([]);
	});
});

describe("the settled frame and the every-turn opt-in (one notification per turn)", () => {
	const settled = (sessionId: string) => ({ type: "turn_settled", data: { sessionId } });
	const created = async (session: unknown) => {
		await deliver(socket, { type: "session_created", data: { session } });
		notifications.length = 0; // the "New session" notice isn't what these tests are about
	};

	test("a hidden tab says 'your turn' on the settled frame, and a working-to-idle change alone says nothing", async () => {
		await created(row("s-mine", ME, false));
		await finishedAfterWorking(socket, (w) => row("s-mine", ME, w));
		expect(notifications).toEqual([]);
		await deliver(socket, settled("s-mine"));
		expect(notifications).toEqual([{ title: "s-mine: your turn", body: "In proj" }]);
	});

	test("every-turn on: one notification per full turn", async () => {
		setEveryTurn(true);
		await created(row("s-mine", ME, false));
		await finishedAfterWorking(socket, (w) => row("s-mine", ME, w));
		await deliver(socket, settled("s-mine"));
		expect(notifications.map((n) => n.title)).toEqual(["s-mine stopped"]);
	});

	test("a visible tab, someone else's session, and a session not in the store give nothing", async () => {
		await created(row("s-mine", ME, false));
		await created(row("s-hers", ALICE, false));
		setDocumentHidden(false);
		await deliver(socket, settled("s-mine"));
		setDocumentHidden(true);
		await deliver(socket, settled("s-hers"));
		await deliver(socket, settled("s-unknown"));
		expect(notifications).toEqual([]);
	});
});

describe("New session notifications are this browser's opt-in", () => {
	const created = (id: string) => ({
		type: "session_created",
		data: { session: row(id, ME, true) },
	});

	test("by default a new session of the viewer's own, in a hidden or a visible tab, says nothing", async () => {
		await deliver(socket, created("s-hidden"));
		setDocumentHidden(false);
		await deliver(socket, created("s-visible"));
		expect(notifications).toEqual([]);
	});

	test("opted in, it says so", async () => {
		setNewSession(true);
		await deliver(socket, created("s-new"));
		expect(notifications.map((n) => n.title)).toEqual(["New session"]);
	});
});

/** A fetch stub that answers the inbox and the session detail read, and counts each. */
const server = {
	inbox: [] as unknown[],
	inboxCalls: 0,
	sessionCalls: [] as string[],
	sessions: new Map<string, unknown>(),
	inboxFails: false,
};
const realFetch = globalThis.fetch;
function installServerStub() {
	server.inbox = [];
	server.inboxCalls = 0;
	server.sessionCalls = [];
	server.sessions = new Map();
	server.inboxFails = false;
	globalThis.fetch = (async (url: string) => {
		const json = (body: unknown, status = 200) =>
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			});
		if (String(url).includes("/auth/me")) {
			return json({
				authenticated: true,
				user: { name: "me", source: "local", id: ME, role: "user", userId: ME },
				signOutUrl: null,
				disableAuth: false,
				allowSignup: false,
				mode: "team",
			});
		}
		if (String(url).includes("/ai/inbox")) {
			server.inboxCalls++;
			if (server.inboxFails) return json({ error: "boom" }, 500);
			return json({ items: server.inbox, total: server.inbox.length, byKind: {} });
		}
		const id = decodeURIComponent(String(url).split("/sessions/")[1] ?? "");
		server.sessionCalls.push(id);
		const session = server.sessions.get(id);
		return session ? json({ session, events: [] }) : json({ error: "not_found" }, 404);
	}) as unknown as typeof fetch;
}
const flush = () =>
	act(async () => {
		for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
	});

describe("a settled turn for a session the list leaves out (own-session policy, not the list)", () => {
	const settled = (sessionId: string) => ({ type: "turn_settled", data: { sessionId } });
	beforeEach(installServerStub);
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	test("the viewer's own session on another machine than the one on screen still says 'your turn'", async () => {
		useDashboardScopeStore.setState({ host: "edge-02" });
		const mine = { ...row("s-mine", ME, false), machine: "build-01" };
		await deliver(socket, { type: "session_updated", data: { session: mine } });
		expect(useSessionStore.getState().sessions).toEqual([]);
		notifications.length = 0;
		await deliver(socket, settled("s-mine"));
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["s-mine: your turn"]);
		expect(server.sessionCalls).toEqual([]);
	});

	test("a team-mode cache miss makes one authorized read and applies the own-session policy to it", async () => {
		server.sessions.set("s-mine", { ...row("s-mine", ME, false), machine: "build-01" });
		server.sessions.set("s-hers", row("s-hers", ALICE, false));
		await deliver(socket, settled("s-mine"));
		await deliver(socket, settled("s-hers"));
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["s-mine: your turn"]);
		expect(server.sessionCalls).toEqual(["s-mine", "s-hers"]);
	});

	test("a failed or refused read never notifies", async () => {
		await deliver(socket, settled("s-gone")); // 404
		await flush();
		expect(notifications).toEqual([]);
		expect(server.sessionCalls).toEqual(["s-gone"]);
	});

	test("solo needs no read: there is no owner to judge", async () => {
		useUserStore.setState({ mode: "solo", userId: null } as never);
		await deliver(socket, settled("s-any"));
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["s-any: your turn"]);
		expect(server.sessionCalls).toEqual([]);
	});

	test("a visible tab reads nothing", async () => {
		setDocumentHidden(false);
		await deliver(socket, settled("s-mine"));
		await flush();
		expect(server.sessionCalls).toEqual([]);
		expect(notifications).toEqual([]);
	});
});

describe("a session that needs the person: a hidden tab hears it, on by default", () => {
	const waiting = (id: string, owner: string | null, ids: string[], anon = 0) => ({
		...row(id, owner, true),
		metadata: { permissionWait: { ids, anon, prevStatus: null } },
	});
	const update = (session: unknown) => ({ type: "session_updated", data: { session } });
	const inboxChanged = { type: "inbox_changed", data: { at: "2026-10-01T00:10:00Z" } };
	const hitl = (id: string, sessionId: string) => ({
		kind: "hitl",
		id,
		sessionId,
		sessionName: `name-${sessionId}`,
		openedAt: "2026-10-01T00:09:30Z",
	});
	beforeEach(() => {
		installServerStub();
		_setInboxReadGapForTest(0);
		_setInboxRetryForTest(10);
		for (const id of ["s-unseen", "s-1", "s-2"]) server.sessions.set(id, row(id, ME, false));
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
		_setInboxReadGapForTest(INBOX_READ_MIN_GAP_MS);
		_setInboxRetryForTest(INBOX_RETRY_MS);
	});

	test("a permission wait opening on the viewer's session notifies a hidden tab, with every-turn off", async () => {
		await deliver(socket, update(waiting("s-mine", ME, ["t1"])));
		expect(notifications).toEqual([{ title: "s-mine needs your approval", body: "In proj" }]);
	});

	test("the same wait redelivered gives no second notification; a new wait id does", async () => {
		await deliver(socket, update(waiting("s-mine", ME, ["t1"])));
		await deliver(socket, update(waiting("s-mine", ME, ["t1"])));
		expect(notifications).toHaveLength(1);
		await deliver(socket, update(row("s-mine", ME, true)));
		await deliver(socket, update(waiting("s-mine", ME, ["t2"])));
		expect(notifications).toHaveLength(2);
	});

	test("resolving a while b remains does not alert; a third id does; the anonymous count only when it rises", async () => {
		await deliver(socket, update(waiting("s-mine", ME, ["a", "b"])));
		expect(notifications).toHaveLength(1);
		await deliver(socket, update(waiting("s-mine", ME, ["b"])));
		expect(notifications).toHaveLength(1);
		await deliver(socket, update(waiting("s-mine", ME, ["b", "c"])));
		expect(notifications).toHaveLength(2);
		await deliver(socket, update(waiting("s-mine", ME, ["b", "c"], 1)));
		expect(notifications).toHaveLength(3);
		await deliver(socket, update(waiting("s-mine", ME, ["b", "c"], 1)));
		await deliver(socket, update(waiting("s-mine", ME, ["b", "c"], 0)));
		expect(notifications).toHaveLength(3);
	});

	test("an anonymous wait counts, and every-turn on doesn't change it", async () => {
		storage.set("agentpulse-notify-every-turn", "true");
		await deliver(socket, update(waiting("s-mine", ME, [], 1)));
		expect(notifications.map((n) => n.title)).toEqual(["s-mine needs your approval"]);
	});

	test("a visible tab says nothing, and a wait that opened while visible isn't announced later", async () => {
		setDocumentHidden(false);
		await deliver(socket, update(waiting("s-mine", ME, ["t1"])));
		setDocumentHidden(true);
		await deliver(socket, update(waiting("s-mine", ME, ["t1"])));
		expect(notifications).toEqual([]);
	});

	test("someone else's wait says nothing in team mode, and everything's in solo", async () => {
		await deliver(socket, update(waiting("s-hers", ALICE, ["t1"])));
		expect(notifications).toEqual([]);
		useUserStore.setState({ mode: "solo", userId: null } as never);
		await deliver(socket, update(waiting("s-hers-2", ALICE, ["t1"])));
		expect(notifications.map((n) => n.title)).toEqual(["s-hers-2 needs your approval"]);
	});

	test("a watcher request is announced from the inbox item, with one authorized read of a session nothing knows", async () => {
		await act(async () => fireVisibilityChange(true)); // baseline: nothing open yet
		await flush();
		notifications.length = 0;
		server.inbox = [hitl("h1", "s-unseen")];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["name-s-unseen needs your reply"]);
		expect(server.sessionCalls).toEqual(["s-unseen"]);
	});

	test("the same request is announced once, a second request is announced too", async () => {
		await act(async () => fireVisibilityChange(true));
		await flush();
		server.inbox = [hitl("h1", "s-1")];
		await deliver(socket, inboxChanged);
		await flush();
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications).toHaveLength(1);
		server.inbox = [hitl("h1", "s-1"), hitl("h2", "s-1")];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications).toHaveLength(2);
	});

	test("a request that was already open when the tab went hidden is never announced; one opened after is", async () => {
		setDocumentHidden(false);
		server.inbox = [hitl("h-open", "s-1")];
		await act(async () => fireVisibilityChange(true)); // the hide records what is open
		await flush();
		await deliver(socket, inboxChanged); // an unrelated change
		await flush();
		expect(notifications).toEqual([]);
		server.inbox = [hitl("h-open", "s-1"), hitl("h-new", "s-2")];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["name-s-2 needs your reply"]);
	});

	test("a request that opens during the baseline read is announced; one open before the tab hid is not", async () => {
		setDocumentHidden(false);
		// The baseline read answers with a request opened an hour ago and one that opened just after the tab hid.
		server.inbox = [
			{ ...hitl("h-before", "s-1"), openedAt: new Date(Date.now() - 3_600_000).toISOString() },
			{ ...hitl("h-during", "s-2"), openedAt: new Date(Date.now() + 50).toISOString() },
		];
		await act(async () => fireVisibilityChange(true));
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["name-s-2 needs your reply"]);
	});

	test("watcher alerts follow the own-session policy: another person's or an unreadable session is silent in team mode, solo alerts all", async () => {
		server.sessions.set("s-hers", row("s-hers", ALICE, false));
		await act(async () => fireVisibilityChange(true));
		await flush();
		server.inbox = [hitl("h-hers", "s-hers"), hitl("h-gone", "s-gone"), hitl("h-mine", "s-1")];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["name-s-1 needs your reply"]);
		useUserStore.setState({ mode: "solo", userId: null } as never);
		server.inbox = [hitl("h-solo", "s-hers-solo")];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications.map((n) => n.title)).toEqual([
			"name-s-1 needs your reply",
			"name-s-hers-solo needs your reply",
		]);
	});

	test("a failed baseline keeps the hide time: the read that finally works still skips what was open before", async () => {
		setDocumentHidden(false);
		server.inbox = [
			{ ...hitl("h-old", "s-1"), openedAt: new Date(Date.now() - 3_600_000).toISOString() },
		];
		server.inboxFails = true;
		_setInboxRetryForTest(60_000); // no retry inside this test: a later change does the reading
		await act(async () => fireVisibilityChange(true));
		await flush();
		expect(server.inboxCalls).toBe(1);
		server.inboxFails = false;
		server.inbox = [
			...server.inbox,
			{ ...hitl("h-after", "s-2"), openedAt: new Date(Date.now() + 50).toISOString() },
		];
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications.map((n) => n.title)).toEqual(["name-s-2 needs your reply"]);
	});

	test("a socket reopening while hidden keeps the hide time and seen set: a request opened meanwhile is announced", async () => {
		setDocumentHidden(false);
		server.inbox = [
			{ ...hitl("h-old", "s-1"), openedAt: new Date(Date.now() - 3_600_000).toISOString() },
		];
		await act(async () => fireVisibilityChange(true));
		await flush();
		expect(notifications).toEqual([]);
		// The socket drops; a request opens while it is down; the socket reopens.
		server.inbox = [
			...server.inbox,
			{ ...hitl("h-away", "s-2"), openedAt: new Date(Date.now() + 50).toISOString() },
		];
		setSystemTime(new Date(Date.now() + 10_000)); // the tab has been hidden a while when the socket comes back
		try {
			await act(async () => {
				socket.onopen?.();
			});
			await flush();
		} finally {
			setSystemTime();
		}
		expect(notifications.map((n) => n.title)).toEqual(["name-s-2 needs your reply"]);
	});

	test("a failed read is retried once after the delay, and no more", async () => {
		await act(async () => fireVisibilityChange(true));
		await flush();
		const before = server.inboxCalls;
		server.inboxFails = true;
		await deliver(socket, inboxChanged);
		await flush();
		await act(async () => {
			await new Promise((r) => setTimeout(r, 80));
		});
		expect(server.inboxCalls - before).toBe(2); // the read and its one retry
		await act(async () => {
			await new Promise((r) => setTimeout(r, 80));
		});
		expect(server.inboxCalls - before).toBe(2);
		// A read that works gives the retry back.
		server.inboxFails = false;
		await deliver(socket, inboxChanged);
		await flush();
		server.inboxFails = true;
		await deliver(socket, inboxChanged);
		await flush();
		await act(async () => {
			await new Promise((r) => setTimeout(r, 80));
		});
		expect(server.inboxCalls - before).toBe(5);
	});

	test("a visible tab, or a tab without notification permission, reads nothing", async () => {
		setDocumentHidden(false);
		await deliver(socket, inboxChanged);
		await flush();
		expect(server.inboxCalls).toBe(0);
		setDocumentHidden(true);
		(globalThis as unknown as { Notification: { permission: string } }).Notification.permission =
			"denied";
		try {
			await deliver(socket, inboxChanged);
			await act(async () => fireVisibilityChange(true));
			await flush();
			expect(server.inboxCalls).toBe(0);
		} finally {
			(globalThis as unknown as { Notification: { permission: string } }).Notification.permission =
				"granted";
		}
	});

	test("a burst coalesces into one read in flight plus one trailing read, and a failed read says nothing", async () => {
		await act(async () => fireVisibilityChange(true));
		await flush();
		const before = server.inboxCalls;
		server.inbox = [hitl("h1", "s-1")];
		await act(async () => {
			for (let i = 0; i < 6; i++) socket.onmessage?.({ data: JSON.stringify(inboxChanged) });
		});
		await flush();
		expect(server.inboxCalls - before).toBeLessThanOrEqual(2);
		expect(notifications).toHaveLength(1);
		server.inboxFails = true;
		await deliver(socket, inboxChanged);
		await flush();
		expect(notifications).toHaveLength(1);
	});

	test("reads are at most one per gap: a second change inside the gap waits for it", async () => {
		_setInboxReadGapForTest(60_000);
		await act(async () => fireVisibilityChange(true));
		await flush();
		const before = server.inboxCalls;
		await deliver(socket, inboxChanged);
		await deliver(socket, inboxChanged);
		await flush();
		expect(server.inboxCalls - before).toBe(0);
	});
});
