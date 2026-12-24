import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PENDING_TTL_MS, type PendingStorage, readPending } from "../../shared/quick-launch.js";
import { ApiError, api } from "../lib/api.js";
import { useUserStore } from "../stores/user-store.js";
import {
	TIMER_MARGIN_MS,
	deferred,
	flush,
	installDomStubs,
	removeDomStubs,
	renderHook,
} from "../test-utils/render-hook.js";
import {
	CHECKING_DELAY_MS,
	MAYBE_STORED_MESSAGE,
	MAYBE_STORED_UNSAVED_MESSAGE,
	PREVIEW_DEBOUNCE_MS,
	forgetQuickLaunchMemory,
	hasPendingQuickLaunch,
	pathExample,
	useQuickLaunch,
} from "./useQuickLaunch.js";

// biome-ignore lint/suspicious/noExplicitAny: the client is replaced method by method
const client = api as any;
const real = { ...api };

function memoryStorage(): PendingStorage & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return {
		data,
		get length() {
			return data.size;
		},
		key: (i) => [...data.keys()][i] ?? null,
		getItem: (k) => data.get(k) ?? null,
		setItem: (k, v) => void data.set(k, v),
		removeItem: (k) => void data.delete(k),
	};
}

const host = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	hostName: `${id}-name`,
	status: "connected",
	platform: "linux",
	arch: "x64",
	trustedRoots: ["/work"],
	ownerUserId: "me",
	capabilities: {},
	...over,
});

// biome-ignore lint/suspicious/noExplicitAny: hand-built preview echoes the request body
function previewFor(body: any, rowOver: Record<string, unknown> = {}) {
	return {
		normalizedTemplate: {
			agentType: body.agentType,
			cwd: body.cwd,
			taskPrompt: body.taskPrompt,
			approvalPolicy: body.approvalPolicy,
			sandboxMode: body.sandboxMode,
		},
		launchSpec: { launchMode: body.launchMode, agentType: body.agentType, cwd: body.cwd },
		warnings: ["preview warning"],
		hostCompatibility: [
			{
				supervisorId: body.requestedSupervisorId,
				ok: true,
				errors: [],
				warnings: ["no approver"],
				...rowOver,
			},
		],
		firstCapableHostId: "other",
		effectivePrivileges: null,
	};
}

const LAUNCH = { id: "L1", status: "queued", createdAt: "2026-12-23T10:00:00Z" };
const wait = (ms: number) => flush(ms + TIMER_MARGIN_MS);

let storage: ReturnType<typeof memoryStorage>;
let previews: unknown[];
let creates: Array<{ body: { metadata: { clientRequestId: string } } }>;

function stubApi(over: Record<string, unknown> = {}) {
	Object.assign(client, {
		getSupervisors: () => Promise.resolve({ supervisors: [host("h1"), host("h2")], total: 2 }),
		listProjects: () => Promise.resolve({ projects: [], total: 0 }),
		getLaunches: () => Promise.resolve({ launches: [], total: 0 }),
		previewTemplate: (body: unknown) => {
			previews.push(body);
			return Promise.resolve(previewFor(body));
		},
		createLaunch: (body: { metadata: { clientRequestId: string } }) => {
			creates.push({ body });
			return Promise.resolve({ launchRequest: LAUNCH });
		},
		...over,
	});
}

async function mounted(opts: Parameters<typeof useQuickLaunch>[0] = {}) {
	const h = renderHook(() => useQuickLaunch({ storage, ...opts }), undefined);
	await h.render(undefined);
	await flush();
	return h;
}

async function fillCwd(h: Awaited<ReturnType<typeof mounted>>, cwd = "/work/app") {
	await h.render(undefined);
	h.current.value?.update({ cwd });
	await h.render(undefined);
	await wait(PREVIEW_DEBOUNCE_MS);
}

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());
beforeEach(() => {
	storage = memoryStorage();
	previews = [];
	creates = [];
	forgetQuickLaunchMemory();
	useUserStore.setState({ userId: "me", mode: "solo", loaded: true } as never);
	stubApi();
});
afterEach(() => Object.assign(api, real));

describe("useQuickLaunch", () => {
	test("the headless Claude default is the restricted run, and the host is chosen once", async () => {
		const h = await mounted();
		const q = h.current.value;
		expect(q?.form.approvalPolicy).toBe("untrusted");
		expect(q?.form.sandboxMode).toBeNull();
		expect(q?.lines.approval).toContain("Restricted run");
		expect(q?.form.hostId).toBe("h1");
		await h.unmount();
	});

	test("a hosts error is kept, and Retry loads again", async () => {
		let calls = 0;
		stubApi({
			getSupervisors: () => {
				calls++;
				return calls === 1
					? Promise.reject(new Error("down"))
					: Promise.resolve({ supervisors: [host("h1")], total: 1 });
			},
		});
		const h = await mounted();
		expect(h.current.value?.hosts.phase).toBe("error");
		await h.current.value?.retryHosts();
		await h.render(undefined);
		await flush();
		expect(h.current.value?.hosts.phase).toBe("ready");
		await h.unmount();
	});

	test("zero live hosts leaves no host chosen", async () => {
		stubApi({
			getSupervisors: () =>
				Promise.resolve({ supervisors: [host("h1", { status: "offline" })], total: 1 }),
		});
		const h = await mounted();
		expect(h.current.value?.liveHosts).toHaveLength(0);
		expect(h.current.value?.form.hostId).toBe("");
		expect(h.current.value?.canStart).toBe(false);
		await h.unmount();
	});

	test("out-of-order previews: the later request's answer wins, a late older one is dropped", async () => {
		const first = deferred<unknown>();
		let n = 0;
		stubApi({
			previewTemplate: (body: unknown) => {
				n++;
				return n === 1 ? first.promise : Promise.resolve(previewFor(body));
			},
		});
		const h = await mounted();
		await fillCwd(h, "/work/a");
		h.current.value?.update({ cwd: "/work/b" });
		await h.render(undefined);
		await wait(PREVIEW_DEBOUNCE_MS);
		first.resolve(
			previewFor({
				...(previews[0] ?? {}),
				agentType: "claude_code",
				cwd: "/work/a",
				taskPrompt: "",
				approvalPolicy: "untrusted",
				sandboxMode: null,
				launchMode: "headless",
				requestedSupervisorId: "h1",
			}),
		);
		await flush();
		expect(h.current.value?.preview?.normalizedTemplate.cwd).toBe("/work/b");
		expect(h.current.value?.previewSettled).toBe(true);
		await h.unmount();
	});

	test("the host row's and the preview's warnings are exposed, and the host doesn't follow the preview", async () => {
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.warnings).toEqual(["no approver", "preview warning"]);
		expect(h.current.value?.form.hostId).toBe("h1");
		await h.unmount();
	});

	test("suppressed sentences are dropped and the behaviour lines become notes", async () => {
		stubApi({
			previewTemplate: (body: never) => {
				const p = previewFor(body);
				p.warnings = ["Task prompt is empty.", "Base instructions are empty.", "keep me"];
				p.hostCompatibility[0].warnings = [
					"No explicit model selected. The provider default will be used.",
					"Headless launches stream visible Claude output back into AgentPulse and exit when the task completes.",
				];
				return Promise.resolve(p);
			},
		});
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.warnings).toEqual(["keep me"]);
		expect(h.current.value?.notes).toEqual([
			"Headless launches stream visible Claude output back into AgentPulse and exit when the task completes.",
		]);
		await h.unmount();
	});

	test("a host's verdict shows only for the preview that matches the form now", async () => {
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.hostRow).not.toBeNull();
		h.current.value?.update({ cwd: "/work/other" });
		await h.render(undefined);
		expect(h.current.value?.hostRow).toBeNull();
		await h.unmount();
	});

	test("a directory the server rewrote is a reason with the example, and the footer says it", async () => {
		stubApi({
			previewTemplate: (body: { cwd: string }) => {
				const p = previewFor(body);
				p.normalizedTemplate.cwd = `/srv${body.cwd.replace(/^~/, "")}`;
				return Promise.resolve(p);
			},
		});
		const h = await mounted();
		await fillCwd(h, "~/proj");
		expect(h.current.value?.reasons[0]).toBe(
			"Write the full path instead of ~, for example /home/you/project.",
		);
		expect(h.current.value?.canStart).toBe(false);
		await fillCwd(h, "proj");
		expect(h.current.value?.reasons[0]).toBe(
			"Enter a full path on h1-name, for example /home/you/project.",
		);
		await h.unmount();
	});

	test("the path example follows the host's platform in both messages", async () => {
		for (const [platform, example] of [
			["darwin", "/Users/you/project"],
			["linux", "/home/you/project"],
		]) {
			stubApi({
				getSupervisors: () =>
					Promise.resolve({ supervisors: [host("h1", { platform })], total: 1 }),
				previewTemplate: (body: { cwd: string }) => {
					const p = previewFor(body);
					p.normalizedTemplate.cwd = `/base/${body.cwd}`;
					return Promise.resolve(p);
				},
			});
			const h = await mounted();
			await fillCwd(h, "~/p");
			expect(h.current.value?.cwdReason).toBe(
				`Write the full path instead of ~, for example ${example}.`,
			);
			await fillCwd(h, "p");
			expect(h.current.value?.cwdReason).toBe(
				`Enter a full path on h1-name, for example ${example}.`,
			);
			await h.unmount();
			forgetQuickLaunchMemory();
		}
	});

	test("an old-host error names the option the dialog shows, without the server's second sentence", async () => {
		stubApi({
			previewTemplate: (body: never) =>
				Promise.resolve(
					previewFor(body, {
						ok: false,
						errors: [
							"h1-name is running an older supervisor that doesn't apply approval policy or sandbox mode, so this launch would run without them. Update the supervisor on that host, or clear both settings.",
						],
						warnings: [],
					}),
				),
		});
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.hostErrors).toEqual([
			'h1-name is running an older supervisor that can\'t apply these settings. Update it, or choose "Use my Claude settings".',
		]);
		expect(h.current.value?.oldHost).toBe(true);
		await h.unmount();
	});

	test("pathExample follows the platform", () => {
		expect(pathExample("win32")).toBe("C:\\work\\project");
		expect(pathExample("darwin")).toBe("/Users/you/project");
		expect(pathExample("linux")).toBe("/home/you/project");
		expect(pathExample(undefined)).toBe("/home/you/project");
	});

	test("a Windows host's example is a drive path", async () => {
		stubApi({
			getSupervisors: () =>
				Promise.resolve({ supervisors: [host("h1", { platform: "win32" })], total: 1 }),
			previewTemplate: (body: { cwd: string }) => {
				const p = previewFor(body);
				p.normalizedTemplate.cwd = `C:\\base\\${body.cwd}`;
				return Promise.resolve(p);
			},
		});
		const h = await mounted();
		await fillCwd(h, "proj");
		expect(h.current.value?.reasons[0]).toBe(
			"Enter a full path on h1-name, for example C:\\work\\project.",
		);
		await h.unmount();
	});

	test("a host error in the preview becomes one footer line, not a repeat of the error", async () => {
		stubApi({
			previewTemplate: (body: never) =>
				Promise.resolve(
					previewFor(body, {
						ok: false,
						errors: ["Working directory is outside the supervisor's trusted roots."],
						warnings: [],
					}),
				),
		});
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.hostErrors).toEqual([
			"/work/app isn't inside a directory h1-name allows (/work).",
		]);
		expect(h.current.value?.reasons).toEqual(["This host can't run it. See the errors above."]);
		await h.unmount();
	});

	test("Checking… doesn't show for a preview answered inside 400 ms", async () => {
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.checking).toBe(false);
		await h.unmount();
		const slow = deferred<unknown>();
		stubApi({ previewTemplate: () => slow.promise });
		const s = await mounted();
		await fillCwd(s);
		await wait(CHECKING_DELAY_MS);
		expect(s.current.value?.checking).toBe(true);
		await s.unmount();
	});

	test("Agent default blocks Start until acknowledged, and changing the host unticks it", async () => {
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.canStart).toBe(true);
		h.current.value?.update({ approvalPolicy: null });
		await h.render(undefined);
		await wait(PREVIEW_DEBOUNCE_MS);
		expect(h.current.value?.needsAgentDefaultAck).toBe(true);
		expect(h.current.value?.canStart).toBe(false);
		h.current.value?.setAgentDefaultAck(true);
		await h.render(undefined);
		expect(h.current.value?.canStart).toBe(true);
		h.current.value?.update({ hostId: "h2" });
		await h.render(undefined);
		expect(h.current.value?.agentDefaultAck).toBe(false);
		await h.unmount();
	});

	test("team mode with a host the viewer doesn't own blocks Start until acknowledged", async () => {
		useUserStore.setState({ userId: "me", mode: "team", loaded: true } as never);
		stubApi({
			getSupervisors: () =>
				Promise.resolve({ supervisors: [host("h1", { ownerUserId: "alice" })], total: 1 }),
		});
		const h = await mounted();
		await fillCwd(h);
		expect(h.current.value?.needsForeignAck).toBe(true);
		expect(h.current.value?.canStart).toBe(false);
		h.current.value?.setForeignHostAck(true);
		await h.render(undefined);
		expect(h.current.value?.canStart).toBe(true);
		await h.unmount();
	});

	test("a remembered host that is offline isn't restored; the fallback says why", async () => {
		const first = await mounted();
		first.current.value?.update({ hostId: "h2" });
		await first.render(undefined);
		await first.unmount();
		stubApi({
			getSupervisors: () =>
				Promise.resolve({
					supervisors: [host("h1"), host("h2", { status: "offline" })],
					total: 2,
				}),
		});
		const h = await mounted();
		expect(h.current.value?.form.hostId).toBe("h1");
		expect(h.current.value?.hostReason).toContain("isn't connected now");
		await h.unmount();
	});

	test("neither acknowledgement survives a close and reopen", async () => {
		const h = await mounted();
		h.current.value?.update({ approvalPolicy: null });
		await h.render(undefined);
		h.current.value?.setAgentDefaultAck(true);
		await h.render(undefined);
		await h.unmount();
		const again = await mounted();
		expect(again.current.value?.form.approvalPolicy).toBeNull();
		expect(again.current.value?.agentDefaultAck).toBe(false);
		expect(again.current.value?.foreignHostAck).toBe(false);
		await again.unmount();
	});

	test("a double submit sends one POST and the launch is returned", async () => {
		const gate = deferred<unknown>();
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return gate.promise;
			},
		});
		const h = await mounted();
		await fillCwd(h);
		const a = h.current.value?.submit();
		const b = h.current.value?.submit();
		gate.resolve({ launchRequest: LAUNCH });
		await flush();
		expect(await a).toEqual(LAUNCH as never);
		expect(await b).toBeNull();
		expect(creates).toHaveLength(1);
		await h.unmount();
	});

	test("changing a field rotates the key", async () => {
		const h = await mounted();
		await fillCwd(h);
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return Promise.reject(new ApiError(400, "no"));
			},
		});
		await h.current.value?.submit();
		h.current.value?.update({ prompt: "different" });
		await h.render(undefined);
		await wait(PREVIEW_DEBOUNCE_MS);
		await h.current.value?.submit();
		expect(creates[0]?.body.metadata.clientRequestId).not.toBe(
			creates[1]?.body.metadata.clientRequestId,
		);
		await h.unmount();
	});

	test("a 400 'Selected host is not connected.' drops the key and the pending entry", async () => {
		stubApi({
			createLaunch: () => Promise.reject(new ApiError(400, "Selected host is not connected.")),
		});
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(storage.data.size).toBe(0);
		expect(h.current.value?.locked).toBe(false);
		expect(h.current.value?.submitError).toContain("not connected");
		await h.unmount();
	});

	test("a 409 says the request changed and drops the key", async () => {
		stubApi({ createLaunch: () => Promise.reject(new ApiError(409, "conflict")) });
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.submitError).toContain("changed since you first pressed Start");
		expect(storage.data.size).toBe(0);
		await h.unmount();
	});

	test("a 504 keeps the key; the next submit resends the stored body with the same id", async () => {
		let fail = true;
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return fail
					? Promise.reject(new ApiError(504, "gateway"))
					: Promise.resolve({ launchRequest: LAUNCH });
			},
		});
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.locked).toBe(true);
		expect(storage.data.size).toBe(1);
		fail = false;
		await h.current.value?.submit();
		expect(creates).toHaveLength(2);
		expect(creates[1]?.body).toEqual(creates[0]?.body as never);
		expect(storage.data.size).toBe(0);
		await h.unmount();
	});

	test("a plain Error and a SyntaxError on a 2xx both keep the key and lock", async () => {
		for (const err of [new Error("opaque redirect"), new SyntaxError("bad json")]) {
			storage.data.clear();
			forgetQuickLaunchMemory();
			stubApi({ createLaunch: () => Promise.reject(err) });
			const h = await mounted();
			await fillCwd(h);
			await h.current.value?.submit();
			await h.render(undefined);
			expect(h.current.value?.locked).toBe(true);
			await h.unmount();
		}
	});

	test("a remount restores the pending attempt locked; recent launches load once and retry", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		let asked = 0;
		stubApi({
			getLaunches: () => {
				asked++;
				return asked === 1
					? Promise.reject(new Error("no"))
					: Promise.resolve({
							launches: Array.from({ length: 7 }, (_, i) => ({ ...LAUNCH, id: `L${i}` })),
							total: 7,
						});
			},
		});
		const h = await mounted();
		expect(h.current.value?.locked).toBe(true);
		expect(h.current.value?.pending?.body.template.cwd).toBe("/work/app");
		expect(asked).toBe(1);
		expect(h.current.value?.recentLaunchesError).toBe(true);
		await h.current.value?.retryRecentLaunches();
		await h.render(undefined);
		expect(asked).toBe(2);
		expect(h.current.value?.recentLaunches).toHaveLength(5);
		await h.unmount();
	});

	test("a restored attempt rebuilds the whole form from the stored body", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		first.current.value?.update({ prompt: "do it", sessionName: "named", hostId: "h2" });
		await first.render(undefined);
		await wait(PREVIEW_DEBOUNCE_MS);
		await first.current.value?.submit();
		await first.unmount();
		forgetQuickLaunchMemory();
		const h = await mounted();
		const f = h.current.value?.form;
		expect(f).toMatchObject({
			hostId: "h2",
			cwd: "/work/app",
			prompt: "do it",
			sessionName: "named",
			agentType: "claude_code",
			approvalPolicy: "untrusted",
		});
		await h.unmount();
	});

	test("hosts are offered in the default host's order", async () => {
		stubApi({
			getSupervisors: () =>
				Promise.resolve({
					supervisors: [host("zeta"), host("alpha", { ownerUserId: "someone" }), host("beta")],
					total: 3,
				}),
		});
		useUserStore.setState({ userId: "me", mode: "team", loaded: true } as never);
		const h = await mounted();
		const ids = h.current.value?.liveHosts.map((x) => x.id);
		expect(ids).toEqual(["beta", "zeta", "alpha"]);
		await h.unmount();
	});

	test("a Retry on the recent launches keeps the error on screen until it answers", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		const slow = deferred<unknown>();
		let asked = 0;
		stubApi({
			getLaunches: () => {
				asked++;
				return asked === 1 ? Promise.reject(new Error("no")) : (slow.promise as never);
			},
		});
		const h = await mounted();
		expect(h.current.value?.recentLaunchesError).toBe(true);
		void h.current.value?.retryRecentLaunches();
		await h.render(undefined);
		expect(h.current.value?.recentLaunchesError).toBe(true);
		expect(h.current.value?.recentLaunchesRetrying).toBe(true);
		slow.resolve({ launches: [], total: 0 });
		await flush();
		await h.render(undefined);
		expect(h.current.value?.recentLaunchesError).toBe(false);
		await h.unmount();
	});

	test("the dashboard's reminder sees a pending attempt for this viewer only", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		expect(hasPendingQuickLaunch("me", storage)).toBe(true);
		expect(hasPendingQuickLaunch("someone-else", storage)).toBe(false);
		expect(hasPendingQuickLaunch("me", null)).toBe(false);
	});

	test("a setItem that throws still ends in the pending state, with the not-saved wording and the same id on retry", async () => {
		let fail = true;
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return fail
					? Promise.reject(new Error("lost"))
					: Promise.resolve({ launchRequest: LAUNCH });
			},
		});
		storage.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		const q = h.current.value;
		expect(q?.phase).toBe("maybe_stored");
		expect(q?.submitting).toBe(false);
		expect(q?.locked).toBe(true);
		expect(q?.submitError).toBe(MAYBE_STORED_UNSAVED_MESSAGE);
		expect(q?.pendingNotice).toBe(MAYBE_STORED_UNSAVED_MESSAGE);
		expect(storage.data.size).toBe(0);
		fail = false;
		await h.current.value?.submit();
		expect(creates).toHaveLength(2);
		expect(creates[1]?.body.metadata.clientRequestId).toBe(
			creates[0]?.body.metadata.clientRequestId,
		);
		await h.unmount();
	});

	test("a request the browser wouldn't keep survives closing and reopening the dialog on the same page", async () => {
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return creates.length === 1
					? Promise.reject(new Error("lost"))
					: Promise.resolve({ launchRequest: LAUNCH });
			},
		});
		storage.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		expect(hasPendingQuickLaunch("me", storage)).toBe(true);
		const h = await mounted();
		const q = h.current.value;
		expect(q?.locked).toBe(true);
		expect(q?.pendingNotice).toBe(MAYBE_STORED_UNSAVED_MESSAGE);
		await h.current.value?.submit();
		expect(creates).toHaveLength(2);
		expect(creates[1]?.body.metadata.clientRequestId).toBe(
			creates[0]?.body.metadata.clientRequestId,
		);
		expect(hasPendingQuickLaunch("me", storage)).toBe(false);
		await h.unmount();
	});

	test("a first load of recent launches isn't a retry; a retry is", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		const slow = deferred<unknown>();
		stubApi({ getLaunches: () => slow.promise as never });
		const h = await mounted();
		expect(h.current.value?.recentLaunchesRetrying).toBe(false);
		slow.resolve({ launches: [], total: 0 });
		await flush();
		await h.render(undefined);
		expect(h.current.value?.recentLaunchesRetrying).toBe(false);
		await h.unmount();
	});

	test("every failed send counts, so the alert can be put back in front of the person", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.failedSends).toBe(1);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.failedSends).toBe(2);
		await h.unmount();
	});

	test("a POSIX path on a Windows host names the drive-path example as the reason", async () => {
		stubApi({
			getSupervisors: () =>
				Promise.resolve({ supervisors: [host("h1", { platform: "win32" })], total: 1 }),
			previewTemplate: (body: never) =>
				Promise.resolve(
					previewFor(body, {
						ok: false,
						errors: [
							"Not a full path on h1-name. Use a drive path (for example C:\\work\\project).",
						],
						warnings: [],
					}),
				),
		});
		const h = await mounted();
		await fillCwd(h, "/tmp/x");
		expect(h.current.value?.reasons[0]).toBe(
			"Not a full path on h1-name. Use a drive path (for example C:\\work\\project).",
		);
		await h.unmount();
	});

	test("with no storage at all the same page keeps the id and says the request wasn't saved", async () => {
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return Promise.reject(new Error("lost"));
			},
		});
		const h = await mounted({ storage: null });
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.submitError).toBe(MAYBE_STORED_UNSAVED_MESSAGE);
		await h.current.value?.submit();
		expect(creates[1]?.body.metadata.clientRequestId).toBe(
			creates[0]?.body.metadata.clientRequestId,
		);
		await h.unmount();
	});

	test("a saved request keeps the ordinary wording; a storage that throws on read holds nothing", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.submitError).toBe(MAYBE_STORED_MESSAGE);
		await h.unmount();
		const broken = {
			...storage,
			get length(): number {
				throw new Error("denied");
			},
			getItem: () => {
				throw new Error("denied");
			},
		} as unknown as PendingStorage;
		expect(hasPendingQuickLaunch("me", broken)).toBe(false);
	});

	test("entering the pending state shows the request as sent, not the untrimmed fields", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const h = await mounted();
		await h.render(undefined);
		h.current.value?.update({ cwd: "  /work/app  ", prompt: "  go  ", sessionName: "  named  " });
		await h.render(undefined);
		await wait(PREVIEW_DEBOUNCE_MS);
		await h.current.value?.submit();
		await h.render(undefined);
		expect(h.current.value?.form).toMatchObject({
			cwd: "/work/app",
			prompt: "go",
			sessionName: "named",
		});
		await h.unmount();
	});

	test("discarding the pending attempt unlocks and the next submit uses a new id", async () => {
		stubApi({
			createLaunch: (body: never) => {
				creates.push({ body });
				return Promise.reject(new Error("lost"));
			},
		});
		const h = await mounted();
		await fillCwd(h);
		await h.current.value?.submit();
		await h.render(undefined);
		h.current.value?.discardPending();
		await h.render(undefined);
		expect(h.current.value?.locked).toBe(false);
		expect(storage.data.size).toBe(0);
		await wait(PREVIEW_DEBOUNCE_MS);
		await h.current.value?.submit();
		expect(creates[1]?.body.metadata.clientRequestId).not.toBe(
			creates[0]?.body.metadata.clientRequestId,
		);
		await h.unmount();
	});

	test("a pending entry older than the TTL isn't restored", async () => {
		stubApi({ createLaunch: () => Promise.reject(new Error("lost")) });
		const first = await mounted();
		await fillCwd(first);
		await first.current.value?.submit();
		await first.unmount();
		const later = Date.now() + PENDING_TTL_MS + 1000;
		expect(readPending(storage, "me", later)).toBeNull();
		const h = await mounted({ now: () => later });
		expect(h.current.value?.locked).toBe(false);
		await h.unmount();
	});
});
