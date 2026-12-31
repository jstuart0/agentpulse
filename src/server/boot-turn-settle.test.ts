/**
 * Boot wiring of the settle module: the ingest route registers its queue probe on import (a missing probe reads
 * "never busy", so a settled push could fire ahead of an unprocessed event), and `index.ts` wires the web frame to the
 * settle listener right after starting the module. Module state is shared inside one `bun test` process and other
 * suites reset it, so the probe is checked in a fresh process that imports the app the way boot does.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SERVER_DIR = import.meta.dir;

describe("settle wiring at boot", () => {
	test("importing the app registers the ingest queue probe", async () => {
		const script = [
			'import "./src/server/db/__test_db.js";',
			'await import("./src/server/app.js");',
			'const settle = await import("./src/server/services/push/turn-settle.js");',
			"process.stdout.write(JSON.stringify({ registered: settle._hasIngestQueueProbeForTest() }));",
		].join("\n");
		const child = Bun.spawn(["bun", "-e", script], {
			cwd: `${SERVER_DIR}/../..`,
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env },
		});
		const out = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		expect(JSON.parse(out.slice(out.lastIndexOf('{"registered"')))).toEqual({ registered: true });
	}, 60_000);

	test("index.ts starts the settle module, then wires the web frame to it, and stops it on exit", () => {
		const index = readFileSync(`${SERVER_DIR}/index.ts`, "utf8");
		const start = index.indexOf("startTurnSettle();");
		const wire = index.indexOf("setTurnSettledListener(notifyTurnSettled);");
		expect(start).toBeGreaterThan(-1);
		expect(wire).toBeGreaterThan(start);
		expect(index).toContain("stopTurnSettle()");
	});
});
