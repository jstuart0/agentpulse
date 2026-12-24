/**
 * Confirms that named test cases ran and passed in a bun junit file.
 *
 *   bun scripts/check-junit-cases.ts <junit.xml> <name>...            every name is a <testcase>, occurs once,
 *                                                                    and has no <skipped/> or <failure/> child
 *   bun scripts/check-junit-cases.ts --expect-fail <junit.xml> <name>...   every name occurs once and fails
 *
 * Exit 0 only when every name satisfies the rule. A missing or unparsable file, a missing name, a duplicated
 * name, a skipped case, or (without --expect-fail) a failed case is exit 1. Used by the plan's binding-case
 * checks, because `bun test <file>` exits 0 when a named case is absent or skipped.
 */
import { existsSync, readFileSync } from "node:fs";

export interface CaseVerdict {
	name: string;
	count: number;
	skipped: boolean;
	failed: boolean;
}

function unescapeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
		.replace(/&amp;/g, "&");
}

/** Every <testcase> in the file, in order. Returns null when the text has no <testsuites> or <testsuite> root. */
export function parseCases(
	xml: string,
): { name: string; skipped: boolean; failed: boolean }[] | null {
	if (!/<testsuites?[\s>]/.test(xml)) return null;
	const cases: { name: string; skipped: boolean; failed: boolean }[] = [];
	const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
	for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
		const attrs = m[1] ?? "";
		const body = m[3] ?? "";
		const nameMatch = /\bname="([^"]*)"/.exec(attrs);
		if (!nameMatch) continue;
		cases.push({
			name: unescapeXml(nameMatch[1] as string),
			skipped: /<skipped\b/.test(body),
			failed: /<failure\b|<error\b/.test(body),
		});
	}
	return cases;
}

export function judge(
	xml: string,
	names: readonly string[],
	expectFail: boolean,
): { ok: boolean; problems: string[] } {
	const cases = parseCases(xml);
	if (cases === null) return { ok: false, problems: ["not a junit file"] };
	const problems: string[] = [];
	for (const name of names) {
		const found = cases.filter((c) => c.name === name);
		if (found.length === 0) {
			problems.push(`missing: ${name}`);
			continue;
		}
		if (found.length > 1) {
			problems.push(`duplicated (${found.length}): ${name}`);
			continue;
		}
		const c = found[0] as (typeof found)[number];
		if (c.skipped) problems.push(`skipped: ${name}`);
		else if (expectFail && !c.failed) problems.push(`expected to fail but passed: ${name}`);
		else if (!expectFail && c.failed) problems.push(`failed: ${name}`);
	}
	return { ok: problems.length === 0, problems };
}

function main(argv: string[]): number {
	const args = [...argv];
	const expectFail = args[0] === "--expect-fail";
	if (expectFail) args.shift();
	const [file, ...names] = args;
	if (!file || names.length === 0) {
		console.error("usage: check-junit-cases.ts [--expect-fail] <junit.xml> <test name>...");
		return 2;
	}
	if (!existsSync(file)) {
		console.error(`no such file: ${file}`);
		return 1;
	}
	const result = judge(readFileSync(file, "utf8"), names, expectFail);
	for (const p of result.problems) console.error(p);
	return result.ok ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
