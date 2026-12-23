import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ENROLLMENT_MAX_BYTES,
	ENROLLMENT_MAX_IDS,
	createEnrollmentWatch,
	parseEnrollment,
} from "./codex-enrollment.js";

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "ap-enroll-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const id = (n: number, length = 12) => `t${String(n).padStart(length - 1, "0")}`;

describe("parseEnrollment", () => {
	test("ids of 7 characters are invalid, 8 and 80 valid, 81 invalid", () => {
		expect(parseEnrollment("a".repeat(7)).ok).toBe(false);
		expect(parseEnrollment("a".repeat(8)).ok).toBe(true);
		expect(parseEnrollment("a".repeat(80)).ok).toBe(true);
		expect(parseEnrollment("a".repeat(81)).ok).toBe(false);
	});

	test("an id with a character outside letters, digits and hyphen is invalid", () => {
		for (const bad of ["abcdefg_h", "abcdefg/h", "abcdefgh ij", "abcdéfgh"]) {
			expect(parseEnrollment(bad).ok).toBe(false);
		}
	});

	test("1,000 distinct ids are valid and 1,001 are not", () => {
		const make = (n: number) => Array.from({ length: n }, (_, i) => id(i)).join("\n");
		const ok = parseEnrollment(make(ENROLLMENT_MAX_IDS));
		expect(ok.ok && ok.ids.size).toBe(ENROLLMENT_MAX_IDS);
		expect(parseEnrollment(make(ENROLLMENT_MAX_IDS + 1)).ok).toBe(false);
	});

	test("duplicates count once, so 1,001 lines of 1,000 distinct ids are valid", () => {
		const lines = Array.from({ length: ENROLLMENT_MAX_IDS }, (_, i) => id(i));
		lines.push(id(0));
		const parsed = parseEnrollment(lines.join("\n"));
		expect(parsed.ok && parsed.ids.size).toBe(ENROLLMENT_MAX_IDS);
	});

	test("65,536 bytes are valid and 65,537 are not", () => {
		const pad = (bytes: number) => `${"#".repeat(bytes - 1)}\n`;
		expect(parseEnrollment(pad(ENROLLMENT_MAX_BYTES)).ok).toBe(true);
		expect(parseEnrollment(pad(ENROLLMENT_MAX_BYTES + 1)).ok).toBe(false);
	});

	test("CRLF line ends are accepted", () => {
		const parsed = parseEnrollment("abcdefgh\r\nijklmnop\r\n");
		expect(parsed.ok && [...parsed.ids]).toEqual(["abcdefgh", "ijklmnop"]);
	});

	test("one leading BOM is accepted", () => {
		const parsed = parseEnrollment("\uFEFFabcdefgh\n");
		expect(parsed.ok && [...parsed.ids]).toEqual(["abcdefgh"]);
	});

	test("no final newline is accepted", () => {
		const parsed = parseEnrollment("abcdefgh");
		expect(parsed.ok && parsed.ids.has("abcdefgh")).toBe(true);
	});

	test("an inline comment, a comment line and blank lines are ignored", () => {
		const parsed = parseEnrollment("# my threads\n\nabcdefgh # the first one\n\n   \nijklmnop#x\n");
		expect(parsed.ok && [...parsed.ids]).toEqual(["abcdefgh", "ijklmnop"]);
	});

	test("an empty file is valid and enrolls nobody", () => {
		const parsed = parseEnrollment("");
		expect(parsed.ok && parsed.ids.size).toBe(0);
	});

	test("an invalid line names its number and makes the whole file invalid", () => {
		const parsed = parseEnrollment("abcdefgh\nbad\nijklmnop\n");
		expect(parsed).toEqual({ ok: false, reason: "a line is not a thread id", line: 2 });
	});
});

let n = 0;
function home(content: string | null, fileMode = 0o600, dirMode = 0o700) {
	const h = join(BASE, `h${++n}`);
	const dir = join(h, ".agentpulse");
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, dirMode);
	if (content !== null) {
		const file = join(dir, "codex-observer-enroll");
		writeFileSync(file, content);
		chmodSync(file, fileMode);
	}
	return h;
}

describe("createEnrollmentWatch", () => {
	test("a missing file enrolls nobody", () => {
		const watch = createEnrollmentWatch({ home: home(null) });
		expect(watch.current().state).toBe("none");
		expect(watch.isEnrolled("abcdefgh")).toBe(false);
	});

	test("a valid file enrolls its ids", () => {
		const watch = createEnrollmentWatch({ home: home("abcdefgh\n") });
		expect(watch.current().state).toBe("ok");
		expect(watch.isEnrolled("abcdefgh")).toBe(true);
		expect(watch.isEnrolled("other-thread")).toBe(false);
	});

	test("a group-writable file is invalid and enrolls nobody; the log names no id", () => {
		const lines: string[] = [];
		const watch = createEnrollmentWatch({
			home: home("abcdefgh\n", 0o660),
			log: (l) => lines.push(l),
		});
		expect(watch.current().state).toBe("invalid");
		expect(watch.isEnrolled("abcdefgh")).toBe(false);
		expect(lines.join("\n")).toContain("enrollment file invalid");
		expect(lines.join("\n")).not.toContain("abcdefgh");
	});

	test("a symlink, a bad line and an oversized file are invalid", () => {
		const linked = home(null);
		writeFileSync(join(BASE, `target${n}`), "abcdefgh\n");
		symlinkSync(join(BASE, `target${n}`), join(linked, ".agentpulse", "codex-observer-enroll"));
		expect(createEnrollmentWatch({ home: linked }).current().state).toBe("invalid");
		expect(createEnrollmentWatch({ home: home("not an id\n") }).current().state).toBe("invalid");
		expect(
			createEnrollmentWatch({ home: home(`${"#".repeat(ENROLLMENT_MAX_BYTES)}\n`) }).current()
				.state,
		).toBe("invalid");
	});

	test("an edit is seen on the next call, and the file is read only when it changed", () => {
		const h = home("abcdefgh\n");
		const watch = createEnrollmentWatch({ home: h });
		watch.current();
		watch.current();
		watch.current();
		expect(watch.counters()).toEqual({ probes: 3, loads: 1 });
		writeFileSync(join(h, ".agentpulse", "codex-observer-enroll"), "abcdefgh\nijklmnop\n");
		expect(watch.isEnrolled("ijklmnop")).toBe(true);
		expect(watch.counters().loads).toBe(2);
	});

	test("L4: a same-size rewrite with the old mtime put back is still seen (ctime is in the signature)", () => {
		const h = home("abcdefgh\n");
		const file = join(h, ".agentpulse", "codex-observer-enroll");
		// A whole-second mtime, so it can be put back exactly.
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		const watch = createEnrollmentWatch({ home: h });
		expect(watch.isEnrolled("abcdefgh")).toBe(true);
		writeFileSync(file, "ijklmnop\n");
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		expect(statSync(file).mtimeMs).toBe(1_700_000_000_000);
		expect(watch.isEnrolled("ijklmnop")).toBe(true);
		expect(watch.isEnrolled("abcdefgh")).toBe(false);
	});

	test("removing an id stops it at the next call", () => {
		const h = home("abcdefgh\nijklmnop\n");
		const watch = createEnrollmentWatch({ home: h });
		expect(watch.isEnrolled("ijklmnop")).toBe(true);
		writeFileSync(join(h, ".agentpulse", "codex-observer-enroll"), "abcdefgh\n");
		expect(watch.isEnrolled("ijklmnop")).toBe(false);
		expect(watch.isEnrolled("abcdefgh")).toBe(true);
	});
});
