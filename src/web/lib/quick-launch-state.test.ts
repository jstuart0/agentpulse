import { afterEach, describe, expect, test } from "bun:test";
import { memory } from "./quick-launch-state.js";

describe("the dialog's memory and sign-out", () => {
	afterEach(() => {
		memory.remembered = null;
		memory.unsaved.clear();
	});

	test("the sign-out event clears the remembered form and unsaved attempts", async () => {
		const target = new EventTarget();
		const holder = globalThis as { window?: unknown };
		const previous = holder.window;
		holder.window = target;
		try {
			// Load the module afresh so it registers on this window.
			const fresh = await import(`./quick-launch-state.js?window=${Math.random()}`);
			fresh.memory.remembered = { form: {} as never };
			fresh.memory.unsaved.set("u:1", {} as never);
			target.dispatchEvent(new Event("agentpulse:sign-out"));
			expect(fresh.memory.remembered).toBeNull();
			expect(fresh.memory.unsaved.size).toBe(0);
		} finally {
			holder.window = previous;
		}
	});
});
