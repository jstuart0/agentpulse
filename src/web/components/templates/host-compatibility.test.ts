import { describe, expect, test } from "bun:test";
import type { SupervisorRecord, TemplateHostCompatibility } from "../../../shared/types.js";
import { joinHostCompatibility } from "./utils.js";

const host = (id: string) =>
	({
		id,
		hostName: `${id}.local`,
		status: "connected",
		platform: "linux",
		arch: "x64",
	}) as SupervisorRecord;

const row = (
	id: string,
	over: Partial<TemplateHostCompatibility> = {},
): TemplateHostCompatibility => ({
	supervisorId: id,
	hostName: `${id}.local`,
	status: "connected",
	platform: "linux",
	arch: "x64",
	ok: true,
	errors: [],
	warnings: ["nobody to approve tool calls"],
	executablePath: "/bin/claude",
	...over,
});

describe("joinHostCompatibility", () => {
	test("returns the server's row for each host, warnings and errors untouched", () => {
		const a = row("a");
		const b = row("b", { ok: false, errors: ["too old"], warnings: [] });
		const joined = joinHostCompatibility([host("a"), host("b")], { hostCompatibility: [b, a] });
		expect(joined.map((j) => j.supervisor.id)).toEqual(["a", "b"]);
		expect(joined[0]?.compatibility).toBe(a);
		expect(joined[1]?.compatibility).toBe(b);
	});

	test("a host the preview didn't name gets the unavailable row", () => {
		const [only] = joinHostCompatibility([host("x")], { hostCompatibility: [] });
		expect(only?.compatibility).toEqual({
			supervisorId: "x",
			hostName: "x.local",
			status: "connected",
			platform: "linux",
			arch: "x64",
			ok: false,
			errors: ["Preview unavailable for this host."],
			warnings: [],
			executablePath: null,
		});
	});

	test("no preview at all is unavailable for every host", () => {
		const joined = joinHostCompatibility([host("a"), host("b")], null);
		expect(joined.every((j) => !j.compatibility.ok)).toBe(true);
	});
});
