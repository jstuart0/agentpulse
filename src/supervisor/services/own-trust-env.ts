/**
 * The supervisor's own TLS trust setting must not reach the agents it starts.
 *
 * The installer's `--ca-cert` sets NODE_EXTRA_CA_CERTS on the supervisor's service so the supervisor can talk to a
 * server with a self-signed certificate. Bun reads that variable once, when the process starts; after that the
 * process keeps its trust whatever the variable says.
 *
 * Two layers, because deleting from `process.env` is not enough on Bun 1.3.12 (measured, `own-trust-env.test.ts`):
 * `Bun.spawn`, `Bun.spawnSync` and `child_process.spawnSync` called with no `env` option still hand the child the
 * variable from the native environment, while an explicit `env` and an async `child_process.spawn` don't.
 *  1. `dropOwnTrustFromEnv()` at the start of `main()` removes it from `process.env` (so every `{ ...process.env }`
 *     and every default async spawn is clean).
 *  2. Every spawn site in the supervisor passes an explicit environment built by `childEnv()`, which never holds it
 *     (`own-trust-env.test.ts` fails on a spawn call that names no `env`).
 * The terminal bridge drops it from its own copy as well.
 */
export const OWN_TRUST_ENV_NAMES = ["NODE_EXTRA_CA_CERTS"] as const;

export function dropOwnTrustFromEnv(env: NodeJS.ProcessEnv = process.env): void {
	for (const name of OWN_TRUST_ENV_NAMES) Reflect.deleteProperty(env, name);
}

/** A copy of the environment for a child, without the supervisor's own trust setting, plus `extra`. */
export function childEnv(
	extra: Record<string, string | undefined> = {},
	base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries({ ...base, ...extra })) {
		if (value !== undefined && !(OWN_TRUST_ENV_NAMES as readonly string[]).includes(name)) {
			env[name] = value;
		}
	}
	return env;
}
