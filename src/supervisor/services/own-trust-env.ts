/**
 * The supervisor's own TLS trust setting must not reach the agents it starts.
 *
 * The installer's `--ca-cert` sets NODE_EXTRA_CA_CERTS on the supervisor's service so the supervisor can talk to a
 * server with a self-signed certificate. Bun reads that variable once, when the process starts; after that the
 * process keeps its trust whatever the variable says. Every child (Claude, Codex, git, a terminal) inherits
 * `process.env`, so left in place it would widen what every agent trusts, which `launch-env-policy.ts` refuses
 * for a launch's own `env`. The supervisor therefore removes it at the start of `main()`, before anything is
 * spawned: one place, covering the spawn sites that pass `process.env` and those that inherit it.
 */
export const OWN_TRUST_ENV_NAMES = ["NODE_EXTRA_CA_CERTS"] as const;

export function dropOwnTrustFromEnv(env: NodeJS.ProcessEnv = process.env): void {
	for (const name of OWN_TRUST_ENV_NAMES) Reflect.deleteProperty(env, name);
}
