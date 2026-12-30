import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { installDomStubs, removeDomStubs, renderHook } from "../../test-utils/render-hook.js";
import { useRefreshAnnouncements } from "./useRefreshAnnouncements.js";

beforeAll(() => installDomStubs());
afterAll(() => removeDomStubs());

describe("useRefreshAnnouncements", () => {
	test("says a held page and a failed refresh once each, and clears them", async () => {
		const said: string[] = [];
		const announce = (text: string) => said.push(text);
		const props = { held: false, refreshFailed: false };
		const h = renderHook(
			(p: typeof props) => useRefreshAnnouncements(p.held, p.refreshFailed, announce),
			props,
		);
		await h.render(props);
		expect(said).toEqual([]);
		await h.render({ held: true, refreshFailed: false });
		await h.render({ held: true, refreshFailed: false });
		expect(said).toEqual(["New changes available."]);
		await h.render({ held: false, refreshFailed: false });
		await h.render({ held: false, refreshFailed: true });
		await h.render({ held: false, refreshFailed: false });
		expect(said).toEqual([
			"New changes available.",
			"",
			"Couldn't refresh. Showing earlier results.",
			"",
		]);
		await h.unmount();
	});
});
