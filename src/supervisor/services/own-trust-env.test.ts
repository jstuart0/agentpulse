import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropOwnTrustFromEnv } from "./own-trust-env.js";

const SOURCE = readFileSync(join(import.meta.dir, "..", "index.ts"), "utf-8");
const OPENSSL = Bun.which("openssl");
const root = mkdtempSync(join(tmpdir(), "ap-own-trust-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the supervisor's certificate setting stays its own", () => {
	test("dropOwnTrustFromEnv removes NODE_EXTRA_CA_CERTS and nothing else", () => {
		const env: NodeJS.ProcessEnv = { NODE_EXTRA_CA_CERTS: "/x.pem", PATH: "/bin", HOME: "/h" };
		dropOwnTrustFromEnv(env);
		expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
	});

	test("main() drops it before the config is read or anything is spawned", () => {
		const main = SOURCE.indexOf("async function main()");
		const call = SOURCE.indexOf("dropOwnTrustFromEnv();", main);
		expect(call).toBeGreaterThan(main);
		expect(call).toBeLessThan(SOURCE.indexOf("await loadSupervisorConfig()", main));
	});

	test("a child started after the drop doesn't see it", () => {
		const prior = process.env.NODE_EXTRA_CA_CERTS;
		process.env.NODE_EXTRA_CA_CERTS = "/server-ca.pem";
		try {
			dropOwnTrustFromEnv();
			const r = spawnSync(process.execPath, [
				"-e",
				"console.log(process.env.NODE_EXTRA_CA_CERTS ?? 'unset')",
			]);
			expect(r.stdout.toString().trim()).toBe("unset");
		} finally {
			if (prior === undefined) Reflect.deleteProperty(process.env, "NODE_EXTRA_CA_CERTS");
			else process.env.NODE_EXTRA_CA_CERTS = prior;
		}
	});

	// The reason dropping is safe: Bun reads the setting at start. Proved against this Bun, with a real TLS server.
	test.skipIf(!OPENSSL)(
		"the process that started with it still trusts the server after the drop; without it, it doesn't",
		() => {
			const key = join(root, "k.pem");
			const crt = join(root, "c.pem");
			const gen = spawnSync(OPENSSL as string, [
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				key,
				"-out",
				crt,
				"-days",
				"2",
				"-subj",
				"/CN=localhost",
				"-addext",
				"subjectAltName=DNS:localhost",
			]);
			expect(gen.status).toBe(0);
			const script = join(root, "probe.ts");
			writeFileSync(
				script,
				`import { readFileSync } from "node:fs";
import { dropOwnTrustFromEnv } from ${JSON.stringify(join(import.meta.dir, "own-trust-env.ts"))};
const srv = Bun.serve({ port: 0, tls: { cert: readFileSync(${JSON.stringify(crt)}), key: readFileSync(${JSON.stringify(key)}) }, fetch: () => new Response("ok") });
dropOwnTrustFromEnv();
try { console.log("fetched:" + (await (await fetch("https://localhost:" + srv.port + "/")).text())); } catch { console.log("refused"); }
srv.stop(true);
`,
			);
			const run = (env: Record<string, string>) =>
				spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH ?? "", ...env } })
					.stdout.toString()
					.trim();
			expect(run({ NODE_EXTRA_CA_CERTS: crt })).toBe("fetched:ok");
			expect(run({})).toBe("refused");
		},
	);
});
