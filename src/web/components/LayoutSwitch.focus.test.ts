/**
 * After a layout switch, focus goes back to the control that was pressed (or, when that is gone, to the drawer's
 * menu button or the page heading) instead of falling to the document, including after the toast's Undo.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { installDomStubs, removeDomStubs, renderHook } from "../test-utils/render-hook.js";

type Action = { label: string; onClick: () => void };
const toasts: Array<{ message: string; action?: Action }> = [];
const realSonner = await import("sonner");
mock.module("sonner", () => ({
	...realSonner,
	toast: Object.assign(
		(message: string, opts?: { action?: Action }) =>
			void toasts.push({ message, action: opts?.action }),
		realSonner.toast,
	),
}));
const { LayoutSwitchDrawerButton, useLayoutSwitch } = await import("./LayoutSwitch.js");

class FakeElement {
	isConnected = true;
	focused = 0;
	focus() {
		this.focused += 1;
	}
}

const g = globalThis as unknown as Record<string, unknown>;
const saved = { HTMLElement: g.HTMLElement, raf: g.requestAnimationFrame };
let doc: Record<string, unknown>;
let heading: FakeElement;
let menu: FakeElement;

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());
beforeEach(() => {
	toasts.length = 0;
	g.HTMLElement = FakeElement;
	g.requestAnimationFrame = (fn: () => void) => {
		fn();
		return 0;
	};
	heading = new FakeElement();
	menu = new FakeElement();
	doc = g.document as Record<string, unknown>;
	doc.querySelector = (selector: string) => (selector === "main h1" ? heading : menu);
	useUiVariantStore.setState({ variant: "current", viewer: "u1" } as never);
});
afterEach(() => {
	g.HTMLElement = saved.HTMLElement;
	g.requestAnimationFrame = saved.raf;
});

describe("focus after a layout switch", () => {
	test("returns to the pressed control, and again after Undo (the toast button is gone by then)", async () => {
		const pressed = new FakeElement();
		doc.activeElement = pressed;
		const hook = renderHook(() => useLayoutSwitch(), undefined);
		await hook.render(undefined);
		hook.current.value?.apply("classic", true);
		expect(pressed.focused).toBe(1);

		doc.activeElement = new FakeElement(); // the toast's Undo has focus now
		toasts[0]?.action?.onClick();
		expect(useUiVariantStore.getState().variant).toBe("current");
		expect(pressed.focused).toBe(2);
		await hook.unmount();
	});

	test("a pressed control that has left the page sends focus to the page heading", async () => {
		const pressed = new FakeElement();
		pressed.isConnected = false;
		doc.activeElement = pressed;
		const hook = renderHook(() => useLayoutSwitch(), undefined);
		await hook.render(undefined);
		hook.current.value?.apply("classic", false);
		expect(pressed.focused).toBe(0);
		expect(heading.focused).toBe(1);
		await hook.unmount();
	});

	test("the drawer's button returns focus to the menu button that opened the drawer", async () => {
		doc.activeElement = new FakeElement();
		const hook = renderHook(() => {
			const el = LayoutSwitchDrawerButton({}) as { props: { onClick: () => void } };
			return el.props.onClick;
		}, undefined);
		await hook.render(undefined);
		hook.current.value?.();
		expect(menu.focused).toBe(1);
		expect(useUiVariantStore.getState().variant).toBe("classic");
		await hook.unmount();
	});

	test("storage whose getter throws still toasts, offers Undo and restores focus", async () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", {
			get() {
				throw new Error("blocked");
			},
			configurable: true,
		});
		try {
			const pressed = new FakeElement();
			doc.activeElement = pressed;
			const hook = renderHook(() => useLayoutSwitch(), undefined);
			await hook.render(undefined);
			hook.current.value?.apply("classic", true);
			expect(toasts).toHaveLength(1);
			expect(toasts[0]?.action?.label).toBe("Undo");
			expect(pressed.focused).toBe(1);
			await hook.unmount();
		} finally {
			if (original) Object.defineProperty(globalThis, "localStorage", original);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});
});
