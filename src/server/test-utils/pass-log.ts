/**
 * Appends `(pass) <name>` to the file named by AP_PASS_LOG, when it is set. Call it as the last
 * statement of a test: the line then exists only if every assertion before it held, so a run's
 * log can prove a named test passed even when the runner's own output was not kept.
 */
import { appendFileSync } from "node:fs";

export function markPassed(name: string): void {
	const path = process.env.AP_PASS_LOG;
	if (path) appendFileSync(path, `(pass) ${name}\n`);
}
