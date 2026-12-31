/**
 * `dispatchEvent`'s `stillValid` check (the settled "Your turn" asks it once the targets are resolved): a turn that
 * moved on while the devices were being read is not sent, and the dedupe place is given back so a later finish of
 * the same session isn't swallowed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetDispatchForTest, configurePushRuntime, dispatchEvent } from "./dispatch.js";
import type { PushDevice, PushEvent } from "./types.js";

const quiet = { info: () => undefined, warn: () => undefined };
const phone: PushDevice = {
	id: "phone",
	userId: "u",
	platform: "ios",
	relayDeviceId: "relay-phone",
	ownerlessKeyId: null,
	sendTokenCiphertext: "t",
	kid: "k",
	publicKey: "AAAA",
	clientServerRef: "r",
	prefs: {},
};

let sent: PushEvent[] = [];
let sendOptions: Array<{ stillValid?: () => boolean } | undefined> = [];

beforeEach(() => {
	sent = [];
	sendOptions = [];
	_resetDispatchForTest();
	configurePushRuntime({
		targets: { resolve: async () => [phone] },
		service: {
			sendToDevices: async (_devices, event, opts) => {
				sent.push(event);
				sendOptions.push(opts);
				return [{ deviceId: "phone", status: "sent", pushId: "p" }];
			},
		},
		logger: quiet,
	});
});
afterEach(() => configurePushRuntime(null));

const settled: PushEvent = { type: "turn_completed", sessionId: "s-1", turnKey: "e1" };

describe("dispatchEvent stillValid pre-send check", () => {
	test("a turn that moved on before the send is settled without sending, and nothing is held for a repeat", async () => {
		const first = await dispatchEvent(settled, undefined, { stillValid: () => false });
		expect(first).toBe("settled");
		expect(sent).toEqual([]);
		// Positive control: the same event right after, still valid this time, is sent (its dedupe place was freed).
		const second = await dispatchEvent(settled, undefined, {
			stillValid: () => true,
		});
		expect(second).toBe("sent");
		expect(sent.map((e) => e.type)).toEqual(["turn_completed"]);
	});

	test("a valid event is sent, and the check travels with it for the relay-post recheck", async () => {
		const stillValid = () => true;
		await dispatchEvent(settled, undefined, { stillValid });
		expect(sendOptions).toHaveLength(1);
		expect(sendOptions[0]?.stillValid).toBe(stillValid);
	});

	test("an event with no check is sent as before, with no option passed", async () => {
		await dispatchEvent({ type: "turn_ended", sessionId: "s-2", turnKey: "e2" });
		expect(sent).toHaveLength(1);
		expect(sendOptions[0]).toBeUndefined();
	});
});
