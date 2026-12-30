import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { useConnectionStore } from "../stores/connection-store.js";
import { useDashboardScopeStore } from "../stores/dashboard-scope-store.js";
import { useEventStore } from "../stores/event-store.js";
import { useInboxSignalStore } from "../stores/inbox-signal-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { _resetIdentityRecheckForTest, useUserStore } from "../stores/user-store.js";
import {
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
	});
}

async function finishedAfterWorking(socket: FakeSocket, session: (working: boolean) => unknown) {
	await deliver(socket, { type: "session_updated", data: { session: session(true) } });
	await deliver(socket, { type: "session_updated", data: { session: session(false) } });
}

const storage = new Map<string, string>();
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

	test("someone else's new session doesn't notify; the viewer's own does", async () => {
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
		globalThis.fetch = (() => {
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
