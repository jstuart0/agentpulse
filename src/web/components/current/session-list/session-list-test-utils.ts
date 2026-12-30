import type { OperationalStatus } from "../../../../shared/session-state.js";
import type { Session } from "../../../../shared/types.js";

export function row(
	id: string,
	status: OperationalStatus = "idle",
	lastActivityAt = "2026-12-30 10:00:00",
): Session {
	return {
		sessionId: id,
		displayName: `name ${id}`,
		status: status === "completed" ? "completed" : "active",
		operationalStatus: status,
		lastActivityAt,
		agentType: "claude_code",
		isWorking: status === "working",
		cwd: "/work/app",
	} as unknown as Session;
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (err: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Lets pending promise callbacks run. */
export const tick = () => new Promise<void>((r) => setTimeout(r, 0));
