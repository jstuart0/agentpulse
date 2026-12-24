/**
 * The Codex observer's enrollment file (AGEN-163, D17): in structural mode the observer reports only the
 * threads a person listed in `~/.agentpulse/codex-observer-enroll`, one thread id per line. The file is
 * trusted the way the exclude rules file is (the same `readTrustedAgentpulseFile`): the caller's own, not
 * writable by others, not a link, at most 64 KiB. Missing or doubtful means nothing is enrolled. It is
 * re-read only when its signature changes, so a scan costs two stat calls.
 *
 * Log lines name no thread id: the file is the person's list of what to report, and the log is not.
 */
import {
	type TrustedFileWording,
	readTrustedAgentpulseFile,
	trustedFileSignature,
} from "../../shared/exclude-rules.js";

export const ENROLLMENT_RELATIVE_PATH = ".agentpulse/codex-observer-enroll";
export const ENROLLMENT_MAX_BYTES = 64 * 1024;
export const ENROLLMENT_MAX_IDS = 1000;
const ENROLLMENT_ID = /^[A-Za-z0-9-]{8,80}$/;

const WORDING: TrustedFileWording = {
	noun: "enrollment file",
	recreateHint: "a new file with `chmod 600`",
	sizeLabel: "64 KiB",
	maxBytes: ENROLLMENT_MAX_BYTES,
};

export type ParsedEnrollment =
	| { ok: true; ids: ReadonlySet<string> }
	| { ok: false; reason: string; line?: number };

/**
 * One id per line; `#` starts a comment anywhere on a line; blank lines, CRLF line ends, one leading BOM, a
 * missing final newline and repeated ids are all fine. A line that is not an id, more than 1,000 distinct
 * ids, or more than 64 KiB makes the whole file invalid: half a list is not a list.
 */
export function parseEnrollment(text: string): ParsedEnrollment {
	if (Buffer.byteLength(text, "utf8") > ENROLLMENT_MAX_BYTES) {
		return { ok: false, reason: "the enrollment file is larger than 64 KiB" };
	}
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const ids = new Set<string>();
	const lines = body.split("\n");
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i] as string;
		if (line.endsWith("\r")) line = line.slice(0, -1);
		const hash = line.indexOf("#");
		if (hash !== -1) line = line.slice(0, hash);
		line = line.trim();
		if (line === "") continue;
		if (!ENROLLMENT_ID.test(line)) {
			return { ok: false, reason: "a line is not a thread id", line: i + 1 };
		}
		ids.add(line);
		if (ids.size > ENROLLMENT_MAX_IDS) {
			return { ok: false, reason: `more than ${ENROLLMENT_MAX_IDS} thread ids` };
		}
	}
	return { ok: true, ids };
}

export interface EnrollmentState {
	state: "none" | "ok" | "invalid";
	ids: ReadonlySet<string>;
	reason?: string;
}

export interface EnrollmentWatch {
	/** The enrollment now: two stat calls, and a read only when the file changed. */
	current(): EnrollmentState;
	isEnrolled(threadId: string): boolean;
	counters(): { probes: number; loads: number };
}

export interface EnrollmentWatchOptions {
	home: string;
	log?: (line: string) => void;
}

const NOBODY: ReadonlySet<string> = new Set();

export function createEnrollmentWatch(options: EnrollmentWatchOptions): EnrollmentWatch {
	const { home, log = () => {} } = options;
	let signature: string | null = null;
	let current: EnrollmentState = { state: "none", ids: NOBODY };
	let probes = 0;
	let loads = 0;

	function load(): EnrollmentState {
		const read = readTrustedAgentpulseFile(home, ENROLLMENT_RELATIVE_PATH, WORDING);
		if (read.state === "none") return { state: "none", ids: NOBODY };
		if (read.state === "invalid") return { state: "invalid", ids: NOBODY, reason: read.reason };
		const parsed = parseEnrollment(read.content);
		if (!parsed.ok) {
			const where = parsed.line !== undefined ? ` (line ${parsed.line})` : "";
			return { state: "invalid", ids: NOBODY, reason: `${parsed.reason}${where}` };
		}
		return { state: "ok", ids: parsed.ids };
	}

	function refresh(): EnrollmentState {
		probes++;
		const next = home ? trustedFileSignature(home, ENROLLMENT_RELATIVE_PATH) : "no-home";
		if (next === signature) return current;
		signature = next;
		loads++;
		const before = current.state;
		current = home ? load() : { state: "none", ids: NOBODY };
		if (current.state === "invalid") {
			log(
				`[codex-observer] enrollment file invalid: ${current.reason}; no Codex thread is reported until it is fixed`,
			);
		} else if (current.state === "ok") {
			log(`[codex-observer] enrollment file read: ${current.ids.size} thread(s) enrolled`);
		} else if (before !== "none") {
			log("[codex-observer] enrollment file removed; no Codex thread is reported");
		}
		return current;
	}

	return {
		current: refresh,
		isEnrolled: (threadId) => refresh().ids.has(threadId),
		counters: () => ({ probes, loads }),
	};
}
