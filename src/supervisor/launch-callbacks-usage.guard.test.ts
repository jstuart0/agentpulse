/** Every place the supervisor builds the gate-backed callbacks for a Claude run also wires usage (AGEN-164). */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dir;
/** Built for Codex or for a resume, which report no Claude usage here (resume's new process is wired when it starts a stream through takeover). */
const NOT_CLAUDE_RUN = new Set(["services/session-resume.ts"]);

function files(dir: string): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, e.name);
		if (e.isDirectory()) out.push(...files(full));
		else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(full);
	}
	return out;
}

describe("launch callbacks carry usage", () => {
	test("each gate-backed callbacks object that reports events also reports usage", () => {
		const offenders: string[] = [];
		let seen = 0;
		for (const file of files(DIR)) {
			const rel = file.slice(DIR.length + 1);
			const text = readFileSync(file, "utf-8");
			const sites = [...text.matchAll(/reportEvents:\s*\(events\)\s*=>\s*gate\.reportEvents\(/g)];
			if (sites.length === 0) continue;
			seen += sites.length;
			if (NOT_CLAUDE_RUN.has(rel)) continue;
			const wired = [...text.matchAll(/reportUsage:\s*\(body\)\s*=>\s*gate\.reportUsage\(/g)]
				.length;
			if (wired < sites.length) offenders.push(rel);
		}
		expect(seen).toBeGreaterThanOrEqual(4);
		expect(offenders).toEqual([]);
	});
});
