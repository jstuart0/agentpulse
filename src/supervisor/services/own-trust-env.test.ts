import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv, dropOwnTrustFromEnv } from "./own-trust-env.js";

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

	// The reason dropping is safe: Bun reads the setting at start. Proved against this Bun, with a real TLS server,
	// for a self-signed certificate that is a CA (openssl's default) and for one that is not (CA:FALSE: the
	// installer accepts both because this Bun trusts both; if a Bun upgrade changes that, this fails).
	for (const basic of ["CA:TRUE", "CA:FALSE"]) {
		test.skipIf(!OPENSSL)(
			`the process that started with it still trusts a self-signed ${basic} server after the drop; without it, it doesn't`,
			() => {
				const key = join(root, `k-${basic}.pem`);
				const crt = join(root, `c-${basic}.pem`);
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
					"-addext",
					`basicConstraints=critical,${basic}`,
				]);
				expect(gen.status).toBe(0);
				const script = join(root, `probe-${basic}.ts`);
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
	}

	test("childEnv leaves the setting out and keeps everything else, with extras", () => {
		const env = childEnv(
			{ LC_ALL: "C", GONE: undefined },
			{ NODE_EXTRA_CA_CERTS: "/x.pem", PATH: "/bin" },
		);
		expect(env).toEqual({ PATH: "/bin", LC_ALL: "C" });
		expect(childEnv({ NODE_EXTRA_CA_CERTS: "/y.pem" }, {})).toEqual({});
	});

	// Measured on Bun 1.3.12: after `delete process.env.X`, a child started with no `env` option can still see X
	// (Bun.spawn, Bun.spawnSync, child_process.spawnSync); a child started with an explicit env can't. The sites
	// pass childEnv(), so what is proved here is the way they start children, with the variable set natively.
	test("a child started the way the supervisor's sites do doesn't see the setting", () => {
		const script = join(root, "children.ts");
		writeFileSync(
			script,
			`import { spawn, spawnSync } from "node:child_process";
import { childEnv, dropOwnTrustFromEnv } from ${JSON.stringify(join(import.meta.dir, "own-trust-env.ts"))};
dropOwnTrustFromEnv();
const probe = ["-e", "process.stdout.write(process.env.NODE_EXTRA_CA_CERTS ?? 'unset')"];
const out: Record<string, string> = {};
out.bunSpawnSync = Bun.spawnSync({ cmd: [process.execPath, ...probe], env: childEnv() }).stdout.toString();
out.nodeSpawnSync = spawnSync(process.execPath, probe, { env: childEnv() }).stdout.toString();
const p = Bun.spawn({ cmd: [process.execPath, ...probe], env: childEnv(), stdout: "pipe" });
out.bunSpawn = await new Response(p.stdout).text();
out.nodeSpawn = await new Promise<string>((resolve) => {
	const c = spawn(process.execPath, probe, { env: childEnv(), stdio: ["ignore", "pipe", "ignore"], detached: true });
	let o = "";
	c.stdout.on("data", (d) => (o += d));
	c.on("close", () => resolve(o));
});
console.log(JSON.stringify(out));
`,
		);
		const r = spawnSync(process.execPath, [script], {
			env: { PATH: process.env.PATH ?? "", NODE_EXTRA_CA_CERTS: "/server-ca.pem" },
		});
		expect(JSON.parse(r.stdout.toString())).toEqual({
			bunSpawnSync: "unset",
			nodeSpawnSync: "unset",
			bunSpawn: "unset",
			nodeSpawn: "unset",
		});
	});

	// The population: every spawn in the supervisor names its environment, so none relies on the inherited one.
	test("every spawn call in src/supervisor passes an env option", () => {
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const full = join(dir, name);
				if (statSync(full).isDirectory()) {
					if (name !== "__fixtures__" && name !== "test-utils") walk(full);
				} else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) files.push(full);
			}
		};
		walk(join(import.meta.dir, ".."));
		const missing: string[] = [];
		let sites = 0;
		for (const file of files) {
			const text = readFileSync(file, "utf-8");
			for (const m of text.matchAll(/(?<![\w.])(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn)\(/g)) {
				let depth = 0;
				let end = m.index + m[0].length - 1;
				for (; end < text.length; end++) {
					if (text[end] === "(") depth++;
					else if (text[end] === ")" && --depth === 0) break;
				}
				sites++;
				// the options object must carry the `env:` key, or the shorthand `env` where this file builds that
				// variable from childEnv / buildActionEnv / buildLaunchEnv
				const options = text.slice(m.index, end);
				const keyed = /\benv\s*:/.test(options);
				const shorthand =
					/[{,]\s*env\s*[,}]/.test(options) &&
					/\bconst env\s*=\s*(?:childEnv|buildActionEnv|buildLaunchEnv)\(/.test(text);
				if (!keyed && !shorthand)
					missing.push(`${file}:${text.slice(0, m.index).split("\n").length}`);
			}
		}
		expect(sites).toBeGreaterThan(10);
		expect(missing).toEqual([]);
	});
});
