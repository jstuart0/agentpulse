/**
 * Fails unless `dist/server/index.js` was built in production mode.
 *
 * Bun inlines `process.env.NODE_ENV` at build time, so a bundle built without `NODE_ENV=production` runs in
 * development mode whatever `bun run start` sets: it serves no web UI, prints the default API key, sets
 * session cookies without Secure and accepts the Vite dev port as an origin. `config.ts` is the one place that
 * reads it into `isProduction`, so the bundle holds that property exactly once, as `true` when built right.
 *
 * Fails closed: if Bun changes how it prints the object, the counts stop matching and this fails.
 * Run after `bun run build:server`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BUNDLE = join(import.meta.dir, "..", "dist", "server", "index.js");

if (!existsSync(BUNDLE)) {
	console.error(`[bundle-production] ${BUNDLE} does not exist; run \`bun run build:server\` first`);
	process.exit(1);
}

const text = readFileSync(BUNDLE, "utf8");
const count = (value: "true" | "false") =>
	[...text.matchAll(new RegExp(`\\bisProduction: ${value}\\b`, "g"))].length;
const production = count("true");
const development = count("false");
console.log(
	`[bundle-production] isProduction: true x${production}, isProduction: false x${development}`,
);

if (production !== 1 || development !== 0) {
	console.error(
		"[bundle-production] FAIL: the server bundle was not built in production mode. `build:server` must run with NODE_ENV=production.",
	);
	process.exit(1);
}
console.log("[bundle-production] OK");
