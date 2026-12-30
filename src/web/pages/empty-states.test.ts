import { describe, expect, test } from "bun:test";
import type { SupervisorRecord } from "../../shared/types.js";
import { showTemplateTiles, templateEditorOpen } from "../components/templates/utils.js";
import { deriveHostsViewState, showHostTiles } from "./hosts-view-state.js";
import { showHeaderNewProject } from "./projects-view-state.js";

/** Empty states instead of zeros (UI usability audit M6). */
describe("Hosts: the zero tiles stay beneath the empty state", () => {
	const host = { id: "h1" } as SupervisorRecord;
	test.each([
		["loading", { loading: true, loadError: null, supervisors: [] }, false],
		["failed", { loading: false, loadError: "down", supervisors: [] }, false],
		["no hosts", { loading: false, loadError: null, supervisors: [] }, false],
		["one host", { loading: false, loadError: null, supervisors: [host] }, true],
	])("%s", (_name, params, tiles) => {
		expect(showHostTiles(deriveHostsViewState(params))).toBe(tiles);
	});
});

describe("Templates: the editor opens on demand, the tiles when there is something to count", () => {
	test.each([
		[null, false, false],
		["t1", false, true],
		[null, true, true],
		["t1", true, true],
	])("selected %p, composing %p -> open %p", (selected, composing, open) => {
		expect(templateEditorOpen(selected, composing)).toBe(open);
	});
	test.each([
		[0, 0, false],
		[1, 0, true],
		[0, 3, true],
	])("hosts %p, launches %p -> tiles %p", (hosts, launches, shown) => {
		expect(showTemplateTiles(hosts, launches)).toBe(shown);
	});
});

describe("Projects: one create action", () => {
	test.each([
		[true, 0, true],
		[false, 0, false],
		[false, 2, true],
	])("loading %p, projects %p -> header button %p", (loading, count, shown) => {
		expect(showHeaderNewProject(loading, count)).toBe(shown);
	});
});
