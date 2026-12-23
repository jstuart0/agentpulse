import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
	scripts: Record<string, string>;
};

describe("package.json build scripts", () => {
	test("build:server pins NODE_ENV=production, because Bun inlines it at build time", () => {
		expect(pkg.scripts["build:server"]).toMatch(
			/^NODE_ENV=production bun build src\/server\/index\.ts /,
		);
	});

	test("the bundle check is wired as a script", () => {
		expect(pkg.scripts["check:server-bundle-production"]).toBe(
			"bun scripts/check-server-bundle-production.ts",
		);
	});
});
