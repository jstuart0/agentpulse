import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const NAME = "AGENTPULSE_TRANSCRIPT_SYNC";

describe("AGENTPULSE_TRANSCRIPT_SYNC is on every environment surface", () => {
	test("Compose passes it through, empty meaning auto", () => {
		expect(read("docker-compose.yml")).toContain(`${NAME}=\${${NAME}:-}`);
	});
	test(".env.example documents it", () => {
		expect(read(".env.example")).toContain(`# ${NAME}=auto`);
	});
	test("the configmap names it", () => {
		expect(read("deploy/k8s/02-configmap.yaml")).toContain(`# ${NAME}: "auto"`);
	});
	test("the README table has a row for it", () => {
		expect(read("README.md")).toMatch(new RegExp(`^\\| \`${NAME}\` \\| \`auto\` \\|`, "m"));
	});
});
